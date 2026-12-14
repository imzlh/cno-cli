import { deepStrictEqual, notDeepStrictEqual, strictEqual, ok, rejects, throws } from 'node:assert';
import { decodeUtf8, encodeUtf8 } from '../_helpers/bytes.ts';

Deno.test('webcrypto: SHA-256 digests are stable, sized and respect BufferSource view ranges', async () => {
    const source = encodeUtf8('xxhelloyy');
    const view = new Uint8Array(source.buffer, source.byteOffset + 2, 5);
    const [sliced, plain, repeated, full] = await Promise.all([
        crypto.subtle.digest({ name: 'SHA-256' }, view),
        crypto.subtle.digest('SHA-256', encodeUtf8('hello')),
        crypto.subtle.digest('SHA-256', encodeUtf8('hello')),
        crypto.subtle.digest('SHA-256', source),
    ]);

    strictEqual(plain.byteLength, 32);
    deepStrictEqual(new Uint8Array(plain), new Uint8Array(repeated));
    deepStrictEqual(new Uint8Array(sliced), new Uint8Array(plain));
    notDeepStrictEqual(new Uint8Array(sliced), new Uint8Array(full));
});

Deno.test('webcrypto upstream: unsupported digest algorithms reject', async () => {
    await rejects(
        () => crypto.subtle.digest('SHA-999', new Uint8Array()),
        error => error instanceof DOMException && error.name === 'NotSupportedError',
    );
});

Deno.test('webcrypto: HMAC hash variants sign, verify and reject tampered data', async () => {
    for (const [hash, size, message] of [['SHA-256', 32, 'message'], ['SHA-384', 48, 'sha384 message']] as const) {
        const key = await crypto.subtle.generateKey(
            { name: 'HMAC', hash },
            true,
            ['sign', 'verify'],
        );
        const data = encodeUtf8(message);
        const signature = await crypto.subtle.sign('HMAC', key, data);
        strictEqual(signature.byteLength, size);
        strictEqual(await crypto.subtle.verify('HMAC', key, signature, data), true);
        strictEqual(await crypto.subtle.verify('HMAC', key, signature, encodeUtf8('messagf')), false);
    }
});

Deno.test('webcrypto upstream: RSA-PSS and RSASSA sign verify round-trips', async () => {
    const data = encodeUtf8('rsa message');
    for (const algorithm of ['RSA-PSS', 'RSASSA-PKCS1-v1_5'] as const) {
        const keyPair = await crypto.subtle.generateKey(
            {
                name: algorithm,
                modulusLength: 2048,
                publicExponent: new Uint8Array([1, 0, 1]),
                hash: 'SHA-256',
            },
            true,
            ['sign', 'verify'],
        );
        ok(keyPair.privateKey.usages.includes('sign'));
        ok(keyPair.publicKey.usages.includes('verify'));

        const signAlgorithm = algorithm === 'RSA-PSS'
            ? { name: algorithm, saltLength: 32 }
            : { name: algorithm };
        const signature = await crypto.subtle.sign(signAlgorithm, keyPair.privateKey, data);
        ok(signature instanceof ArrayBuffer);
        ok(signature.byteLength > 0);
        strictEqual(await crypto.subtle.verify(signAlgorithm, keyPair.publicKey, signature, data), true);
        strictEqual(await crypto.subtle.verify(signAlgorithm, keyPair.publicKey, signature, encodeUtf8('tampered')), false);
    }
});

Deno.test('webcrypto: Ed25519 publisher signatures survive raw public key transfer', async () => {
    const { subtle } = crypto;
    const { privateKey, publicKey } = await subtle.generateKey('Ed25519', false, ['sign', 'verify']);
    strictEqual(privateKey.algorithm.name, 'Ed25519');
    deepStrictEqual(privateKey.usages, ['sign']);
    deepStrictEqual(publicKey.usages, ['verify']);
    const data = encodeUtf8('xartifact digest').subarray(1);
    const signature = new Uint8Array(await subtle.sign('ed25519', privateKey, data));
    strictEqual(signature.byteLength, 64);
    const raw = new Uint8Array(await subtle.exportKey('raw', publicKey));
    strictEqual(raw.byteLength, 32);
    const imported = await subtle.importKey('raw', raw.buffer, { name: 'Ed25519' }, false, ['verify']);
    raw.fill(0);
    strictEqual(await subtle.verify('Ed25519', imported, signature, data), true);
    strictEqual(await subtle.verify('Ed25519', publicKey, signature, encodeUtf8('artifact digest')), true);
    const shared = new Uint8Array(new SharedArrayBuffer(32));
    await rejects(() => subtle.importKey('raw', shared, 'Ed25519', true, ['verify']), TypeError);
    await rejects(() => subtle.sign('Ed25519', privateKey, shared.subarray(0, 0)), TypeError);
    await rejects(() => subtle.verify('Ed25519', imported, shared, data), TypeError);
    await rejects(() => subtle.verify('Ed25519', imported, signature, {} as BufferSource), TypeError);
    signature[0] ^= 1;
    strictEqual(await subtle.verify('Ed25519', imported, signature, data), false);
    strictEqual(await subtle.verify('Ed25519', imported, signature.subarray(1), data), false);
    await rejects(() => subtle.generateKey('Ed25519', true, ['verify']), { name: 'SyntaxError' });
    await rejects(() => subtle.importKey('raw', raw, 'Ed25519', true, ['sign']), { name: 'SyntaxError' });
    await rejects(() => subtle.importKey('raw', raw.subarray(1), 'Ed25519', true, ['verify']), { name: 'DataError' });
    await rejects(() => subtle.sign('Ed25519', publicKey, data), { name: 'InvalidAccessError' });
    await rejects(() => subtle.exportKey('raw', imported), { name: 'InvalidAccessError' });
});

Deno.test('webcrypto: Ed25519 verifies the empty message in RFC 8032 section 7.1', async () => {
    const raw = Uint8Array.fromHex('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a');
    const signature = Uint8Array.fromHex('e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155'
        + '5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b');
    const padded = new Uint8Array(34);
    padded.set(raw, 1);
    const key = await crypto.subtle.importKey('raw', new DataView(padded.buffer, 1, 32), 'Ed25519', false, ['verify']);
    strictEqual(await crypto.subtle.verify('Ed25519', key, signature, new Uint8Array()), true);
    strictEqual(await crypto.subtle.verify('Ed25519', key, signature, new Uint8Array([0])), false);
});

Deno.test('webcrypto upstream: ECDSA sign verify and key direction errors', async () => {
    const keyPair = await crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-384' },
        true,
        ['sign', 'verify'],
    );
    const algorithm = { name: 'ECDSA', hash: 'SHA-384' };
    const data = encodeUtf8('ecdsa message');
    const signature = await crypto.subtle.sign(algorithm, keyPair.privateKey, data);
    ok(signature instanceof ArrayBuffer);
    strictEqual(await crypto.subtle.verify(algorithm, keyPair.publicKey, signature, data), true);
    strictEqual(await crypto.subtle.verify(algorithm, keyPair.publicKey, signature, encodeUtf8('tampered')), false);

    await rejects(() => crypto.subtle.sign(algorithm, keyPair.publicKey, data), DOMException);
    await rejects(() => crypto.subtle.verify(algorithm, keyPair.privateKey, signature, data), DOMException);
});

Deno.test('webcrypto: AES-GCM round-trips and rejects incorrect or missing IVs', async () => {
    const key = await crypto.subtle.generateKey(
        { name: 'AES-GCM', length: 256 },
        true,
        ['encrypt', 'decrypt'],
    );
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = encodeUtf8('secret-data');
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
    ok(ct.byteLength > plaintext.byteLength, 'ciphertext must include tag');
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
    strictEqual(decodeUtf8(pt), 'secret-data');
    const badIv = iv.slice();
    badIv[0] ^= 1;
    await rejects(() => crypto.subtle.decrypt({ name: 'AES-GCM', iv: badIv }, key, ct), DOMException);
    await rejects(() => crypto.subtle.decrypt({ name: 'AES-GCM', badIv } as unknown as AesGcmParams, key, ct));
});

Deno.test('webcrypto upstream: RSA-OAEP preserves hashes, labels and plaintext size limits', async () => {
    for (const [hash, maxLength] of [['SHA-256', 190], ['SHA-512', 126]] as const) {
        const keyPair = await crypto.subtle.generateKey(
            {
                name: 'RSA-OAEP',
                modulusLength: 2048,
                publicExponent: new Uint8Array([1, 0, 1]),
                hash,
            },
            true,
            ['encrypt', 'decrypt'],
        );
        for (const label of [undefined, encodeUtf8('oaep context')]) {
            const algorithm = { name: 'RSA-OAEP', label };
            const plaintext = new Uint8Array(maxLength).fill(0x61);
            const encrypted = await crypto.subtle.encrypt(algorithm, keyPair.publicKey, plaintext);
            ok(encrypted instanceof ArrayBuffer);
            strictEqual(encrypted.byteLength, 256);

            const decrypted = await crypto.subtle.decrypt(algorithm, keyPair.privateKey, encrypted);
            deepStrictEqual(new Uint8Array(decrypted), plaintext);

            await rejects(
                () => crypto.subtle.encrypt(algorithm, keyPair.publicKey, new Uint8Array(maxLength + 1)),
                error => error instanceof DOMException && error.name === 'OperationError',
            );
        }
    }
});

Deno.test('webcrypto upstream: AES-GCM tagLength is measured in bits', async () => {
    const key = await crypto.subtle.importKey(
        'raw',
        new Uint8Array(32),
        'AES-GCM',
        false,
        ['encrypt', 'decrypt'],
    );
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = crypto.getRandomValues(new Uint8Array(32));

    const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, tagLength: 96 }, key, plaintext);
    strictEqual(encrypted.byteLength, plaintext.byteLength + 12);

    const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, tagLength: 96 }, key, encrypted);
    deepStrictEqual(new Uint8Array(decrypted), plaintext);

    await rejects(
        () => crypto.subtle.decrypt({ name: 'AES-GCM', iv, tagLength: 128 }, key, encrypted),
        DOMException,
    );
    await rejects(
        () => crypto.subtle.encrypt({ name: 'AES-GCM', iv, tagLength: 24 }, key, plaintext),
        DOMException,
    );
});

Deno.test('webcrypto upstream: AES-GCM rejects ciphertext shorter than its tag', async () => {
    const key = await crypto.subtle.importKey(
        'raw',
        new Uint8Array(16),
        'AES-GCM',
        false,
        ['decrypt'],
    );
    const iv = new Uint8Array(12);

    await rejects(
        () => crypto.subtle.decrypt({ name: 'AES-GCM', iv, tagLength: 128 }, key, new Uint8Array(15)),
        error => error instanceof DOMException && error.name === 'OperationError',
    );
});

Deno.test('webcrypto upstream: HMAC raw, JWK and wrapped keys match known vector', async () => {
    const rawKey = new Uint8Array([
        1, 2, 3, 4, 5, 6, 7, 8,
        9, 10, 11, 12, 13, 14, 15, 16,
    ]);
    const jwk: JsonWebKey = {
        kty: 'oct',
        k: 'AQIDBAUGBwgJCgsMDQ4PEA',
        alg: 'HS256',
        ext: true,
        key_ops: ['sign'],
    };
    const expected = new Uint8Array([
        59, 170, 255, 216, 51, 141, 51, 194,
        213, 48, 41, 191, 184, 40, 216, 47,
        130, 165, 203, 26, 163, 43, 38, 71,
        23, 122, 222, 1, 146, 46, 182, 87,
    ]);
    const raw = await crypto.subtle.importKey('raw', rawKey, { name: 'HMAC', hash: 'SHA-256' }, true, ['sign']);
    const fromJwk = await crypto.subtle.importKey('jwk', jwk, { name: 'HMAC', hash: 'SHA-256' }, true, ['sign']);

    for (const key of [raw, fromJwk]) {
        deepStrictEqual(new Uint8Array(await crypto.subtle.sign('HMAC', key, new Uint8Array([1, 2, 3, 4]))), expected);
    }
    deepStrictEqual(new Uint8Array(await crypto.subtle.exportKey('raw', raw)), rawKey);
    deepStrictEqual(await crypto.subtle.exportKey('jwk', fromJwk), jwk);

    const wrappingKey = await crypto.subtle.generateKey(
        { name: 'AES-GCM', length: 128 },
        true,
        ['wrapKey', 'unwrapKey'],
    );
    const iv = new Uint8Array(12);
    const wrapped = await crypto.subtle.wrapKey('jwk', fromJwk, wrappingKey, { name: 'AES-GCM', iv });
    const unwrapped = await crypto.subtle.unwrapKey(
        'jwk',
        wrapped,
        wrappingKey,
        { name: 'AES-GCM', iv },
        { name: 'HMAC', hash: 'SHA-256' },
        true,
        ['sign'],
    );
    deepStrictEqual(new Uint8Array(await crypto.subtle.sign('HMAC', unwrapped, new Uint8Array([1, 2, 3, 4]))), expected);
});

Deno.test('webcrypto upstream: HMAC JWK accepts use sig and base64url key material', async () => {
    const key = await crypto.subtle.importKey(
        'jwk',
        {
            kty: 'oct',
            use: 'sig',
            alg: 'HS256',
            k: 'HnZXRyDKn-_G5Fx4JWR1YA',
        },
        { name: 'HMAC', hash: 'SHA-256' },
        true,
        ['sign', 'verify'],
    );

    strictEqual(key instanceof CryptoKey, true);
    strictEqual((key.algorithm as HmacKeyAlgorithm).length, 128);
    const exported = await crypto.subtle.exportKey('jwk', key);
    strictEqual(exported.k, 'HnZXRyDKn-_G5Fx4JWR1YA');
    deepStrictEqual(exported.key_ops, ['sign', 'verify']);
});

Deno.test('webcrypto upstream: HMAC generation uses hash block-size defaults for JWK', async () => {
    const key = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-512' }, true, ['sign']);
    strictEqual(key.type, 'secret');
    strictEqual(key.extractable, true);
    deepStrictEqual(key.usages, ['sign']);
    strictEqual((key.algorithm as HmacKeyAlgorithm).length, 1024);

    const exported = await crypto.subtle.exportKey('jwk', key);
    strictEqual(exported.kty, 'oct');
    strictEqual(exported.alg, 'HS512');
    deepStrictEqual(exported.key_ops, ['sign']);
    strictEqual(exported.ext, true);
    ok(typeof exported.k === 'string');
    strictEqual(exported.k.length, 171);
});

Deno.test('webcrypto upstream: CryptoKey rejects construction, forbidden usage and non-extractable export', async () => {
    throws(() => new CryptoKey(), TypeError);

    const key = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    await rejects(() => crypto.subtle.verify('HMAC', key, new Uint8Array(32), new Uint8Array(2)));
    await rejects(() => crypto.subtle.exportKey('raw', key), DOMException);
});

Deno.test('webcrypto upstream: PBKDF2 deriveKey and deriveBits are deterministic', async () => {
    const baseKey = await crypto.subtle.importKey(
        'raw',
        encodeUtf8('password'),
        'PBKDF2',
        false,
        ['deriveKey', 'deriveBits'],
    );
    const salt = encodeUtf8('salt');
    const params = { name: 'PBKDF2', salt, iterations: 1000, hash: 'SHA-256' };
    const bits1 = await crypto.subtle.deriveBits(params, baseKey, 128);
    const bits2 = await crypto.subtle.deriveBits(params, baseKey, 128);
    strictEqual(bits1.byteLength, 16);
    deepStrictEqual(new Uint8Array(bits1), new Uint8Array(bits2));

    const derived = await crypto.subtle.deriveKey(
        params,
        baseKey,
        { name: 'HMAC', hash: 'SHA-256' },
        true,
        ['sign'],
    );
    ok(derived instanceof CryptoKey);
    strictEqual(derived.type, 'secret');
    strictEqual(derived.extractable, true);
    deepStrictEqual(derived.usages, ['sign']);
    strictEqual((derived.algorithm as HmacKeyAlgorithm).length, 512);
});

Deno.test('webcrypto upstream: PBKDF2 SHA-1 matches RFC 6070 vector', async () => {
    const baseKey = await crypto.subtle.importKey(
        'raw',
        encodeUtf8('password'),
        'PBKDF2',
        false,
        ['deriveBits'],
    );
    const bits = await crypto.subtle.deriveBits({
        name: 'PBKDF2',
        salt: encodeUtf8('salt'),
        iterations: 1,
        hash: 'SHA-1',
    }, baseKey, 160);

    deepStrictEqual(new Uint8Array(bits), new Uint8Array([
        0x0c, 0x60, 0xc8, 0x0f, 0x96, 0x1f, 0x0e, 0x71, 0xf3, 0xa9,
        0xb5, 0x24, 0xaf, 0x60, 0x12, 0x06, 0x2f, 0xe0, 0x37, 0xa6,
    ]));
});

Deno.test('webcrypto upstream: HKDF and ECDH deriveBits length semantics', async () => {
    const hkdfKey = await crypto.subtle.importKey('raw', new Uint8Array([0, 1, 2, 3]), 'HKDF', false, ['deriveBits']);
    const hkdfBits = await crypto.subtle.deriveBits({
        name: 'HKDF',
        hash: 'SHA-256',
        salt: new Uint8Array([4, 5, 6, 7]),
        info: new Uint8Array([8, 9]),
    }, hkdfKey, 128);
    strictEqual(hkdfBits.byteLength, 16);

    const keyPair = await crypto.subtle.generateKey(
        { name: 'ECDH', namedCurve: 'P-256' },
        true,
        ['deriveBits', 'deriveKey'],
    );
    const full = await crypto.subtle.deriveBits({ name: 'ECDH', public: keyPair.publicKey }, keyPair.privateKey, null);
    strictEqual(full.byteLength, 32);
    const shorter = await crypto.subtle.deriveBits({ name: 'ECDH', public: keyPair.publicKey }, keyPair.privateKey, 128);
    strictEqual(shorter.byteLength, 16);
    await rejects(
        () => crypto.subtle.deriveBits({ name: 'ECDH', public: keyPair.publicKey }, keyPair.privateKey, 512),
        DOMException,
    );
});

Deno.test('webcrypto upstream: AES-CBC import encrypt decrypt round-trips', async () => {
    const key = await crypto.subtle.importKey(
        'raw',
        new Uint8Array(16),
        { name: 'AES-CBC' },
        true,
        ['encrypt', 'decrypt'],
    );
    const iv = new Uint8Array(16);
    const encrypted = await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, key, new Uint8Array([1, 2, 3, 4, 5, 6]));
    strictEqual(encrypted.byteLength, 16);
    const decrypted = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, key, encrypted);
    deepStrictEqual(new Uint8Array(decrypted), new Uint8Array([1, 2, 3, 4, 5, 6]));
});

Deno.test('webcrypto upstream: getRandomValues supports integer typed arrays', () => {
    const views = [
        new Int8Array(32),
        new Uint8Array(32),
        new Uint8ClampedArray(32),
        new Int16Array(8),
        new Uint16Array(8),
        new Int32Array(8),
        new Uint32Array(8),
        new BigInt64Array(8),
        new BigUint64Array(8),
    ];

    for (const view of views) {
        strictEqual(crypto.getRandomValues(view), view);
        ok(new Uint8Array(view.buffer, view.byteOffset, view.byteLength).some(byte => byte !== 0), `${view.constructor.name} should be filled`);
    }
});

Deno.test('webcrypto upstream: getRandomValues rejects non-integer views and oversize input', () => {
    throws(() => crypto.getRandomValues(new Float32Array(2)), { name: 'TypeMismatchError' });
    throws(() => crypto.getRandomValues(new Float64Array(2)), { name: 'TypeMismatchError' });
    throws(() => crypto.getRandomValues(new DataView(new ArrayBuffer(8))), { name: 'TypeMismatchError' });
    throws(() => crypto.getRandomValues(new Uint8Array(65537)), { name: 'QuotaExceededError' });
});

Deno.test('webcrypto upstream: randomUUID returns RFC 4122 version 4 UUID strings', () => {
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    const pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

    ok(pattern.test(first));
    ok(pattern.test(second));
    strictEqual(first === second, false);
});
