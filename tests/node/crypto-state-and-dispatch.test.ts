import { strictEqual, throws } from 'node:assert';
import * as crypto from 'node:crypto';

Deno.test('crypto: every native hash keeps copied digest branches independent', () => {
    for (const algorithm of [
        'md5', 'ripemd160', 'sha1', 'sha224', 'sha256', 'sha384', 'sha512',
        'sha512-224', 'sha512-256', 'sha3-224', 'sha3-256', 'sha3-384',
        'sha3-512', 'blake2b512', 'blake2s256',
    ]) {
        const input = Buffer.from('prefix:');
        const base = crypto.createHash(algorithm).update(input);
        const left = base.copy();
        const right = base.copy();
        input.fill(0);
        strictEqual(left.update('left').digest('hex'), crypto.hash(algorithm, 'prefix:left'), algorithm);
        strictEqual(base.update('base'), base);
        strictEqual(base.digest('hex'), crypto.hash(algorithm, 'prefix:base'), algorithm);
        strictEqual(right.update('right').digest('hex'), crypto.hash(algorithm, 'prefix:right'), algorithm);
        for (const state of [base, left, right]) {
            throws(() => state.update('after'), { code: 'ERR_CRYPTO_HASH_FINALIZED', message: /Digest already called/ });
            throws(() => state.digest(), { code: 'ERR_CRYPTO_HASH_FINALIZED', message: /Digest already called/ });
            throws(() => state.digest('hex'), { code: 'ERR_CRYPTO_HASH_FINALIZED', message: /Digest already called/ });
            throws(() => state.copy(), { code: 'ERR_CRYPTO_HASH_FINALIZED', message: /Digest already called/ });
        }
    }
});

Deno.test('crypto: native and buffered HMACs consume input and finalize consistently', () => {
    // Expected values from Node.js cover native, generic, and empty-key paths.
    const vectors = [
        ['sha1', '', 'a2202c38c0d2dfd588dbf2ed5c2b1d10f0c507b3'],
        ['sha1', 'secret', 'f30180e52866544e40705d7fffc5e9ede64c8dba'],
        ['sha256', '', '34e44df4878f1f905d4517ab9ac31a47589f6f0b418788f696d1add75a96efb7'],
        ['sha256', 'secret', 'dcb07fa23f63c43de16e0f362193b1c6cef4bd4bd8413846768892a1c1b36f8a'],
        ['sha512', '', 'a3d71c67d9238711c6df8aa1975d70fbea5fb8a01cea0629475ed9061deb7771d20b3c040eaaceefaf3de9d4486d679f0cae72d2f4130e90ec40d0a781623b38'],
        ['sha512', 'secret', '99e5871089af8652ab74fa732ed9b80fe45e853f9c3f0c6a2b7afb957ad0151a9e08789517476b42ed428be68f0affa724912ee4d6963497d587a844615f7b29'],
        ['sha512-224', '', '0a83212c75bac8a508c4acf18cc5a27af0cfab4d99347ec5219482e4'],
        ['sha512-224', 'secret', 'cacd95c11439bffc56c448f1157c92ce643a8e712af4fa204fe1be2b'],
    ];
    for (const [algorithm, key, expected] of vectors) {
        const input = Buffer.from('prefix:');
        const state = crypto.createHmac(algorithm, key).update(input);
        input.fill(0);
        strictEqual(state.update('payload'), state);
        strictEqual(state.digest('hex'), expected, `${algorithm}/${key}`);
        strictEqual(state.digest('hex'), '');
        strictEqual(state.digest().byteLength, 0);
        throws(() => state.update('after'), { code: 'ERR_CRYPTO_HASH_FINALIZED', message: /Digest already called/ });
    }
});

Deno.test('crypto: RSA digest aliases agree between one-shot and streaming signatures', () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
    const data = Buffer.from('signature dispatch');
    for (const algorithm of ['sha224', 'sha256', 'sha384', 'sha512']) {
        const alias = `RSA-${algorithm.toUpperCase()}`;
        const signature = crypto.sign(alias, data, privateKey);
        strictEqual(Buffer.isBuffer(signature), true, algorithm);
        strictEqual(crypto.sign(algorithm, data, privateKey).toString('hex'), signature.toString('hex'), algorithm);
        const streamed = crypto.createSign(alias).update('signature ').update('dispatch').sign(privateKey);
        strictEqual(streamed.toString('hex'), signature.toString('hex'), algorithm);
        const signatureHex = crypto.createSign(algorithm).update(data).sign(privateKey, 'hex');
        strictEqual(signatureHex, signature.toString('hex'), algorithm);
        strictEqual(crypto.createVerify(alias).update(data).verify(publicKey, signatureHex, 'hex'), true, algorithm);
        strictEqual(crypto.verify(alias, data, publicKey, streamed), true, algorithm);
        strictEqual(crypto.verify(algorithm, data, publicKey, signature), true, algorithm);
        strictEqual(crypto.createVerify(algorithm.toUpperCase()).update(data).verify(publicKey, signature), true, algorithm);
        if (algorithm !== 'sha256') strictEqual(crypto.verify('sha256', data, publicKey, signature), false, algorithm);
        strictEqual(crypto.verify(alias, Buffer.from('tampered'), publicKey, signature), false, algorithm);
        const altered = Buffer.from(signature);
        altered[0] ^= 1;
        strictEqual(crypto.createVerify(alias).update(data).verify(publicKey, altered), false, algorithm);
    }

    for (const algorithm of ['not-a-digest', 'toString', '__proto__']) {
        throws(() => crypto.sign(algorithm, data, privateKey));
        throws(() => crypto.verify(algorithm, data, publicKey, Buffer.alloc(128)));
        throws(() => crypto.createSign(algorithm).update(data).sign(privateKey));
        throws(() => crypto.createVerify(algorithm).update(data).verify(publicKey, Buffer.alloc(128)));
    }
});

const aesPlaintext = Buffer.from(Array.from({ length: 33 }, (_, index) => (index * 17 + 3) & 255));
const aesKey = Buffer.from(Array.from({ length: 32 }, (_, index) => index));
const aesIv = Buffer.from(Array.from({ length: 16 }, (_, index) => index + 16));
const aesLengths = [0, 1, 15, 16, 17, 31, 32, 33] as const;

// Node.js v24.22.3: raw first two blocks, then the final padded block at each aesLengths entry.
const aesVectors = [
    [128, 'ecb', 'd13755623b1238fbd2e7bbe7d1c35e19f7af4379c5807b63d94907c59149aa63', [
        '954f64f2e4e86e9eee82d20216684899', '1de7740872ce6600fe65a9c1f68d3c11',
        '8e6f122cb93016ddb48f93fce2a8a770', '954f64f2e4e86e9eee82d20216684899',
        '5d3b0e080489f29fe3364ce0ba3a0c4b', '63e3ea9d1e6a8f52d8a3b528d344f46e',
        '954f64f2e4e86e9eee82d20216684899', 'fba90be506e0cdc9ad930527d5a236e4',
    ]],
    [128, 'cbc', '5c946afceded72dc0c5e0eb47a18117caaac00bf91d2f19aca59d33cde23a989', [
        '0a940bb5416ef045f1c39458c653ea5a', '135b12a05b9feffed16dd2dda1e5bcef',
        'd54db6440a00ae90034147dac2810771', '938a41810f55ce41f42578749be4b9de',
        '8c6b2e9024b1dbd58621b8d759f890ff', '6045c21add495f24cbc1c933ff7c513c',
        '5ecea68fb9e0b6986a04e043bd004c74', '664cac8035829775a5e147836df05885',
    ]],
    [192, 'ecb', 'f761a38dbac09b0a3188df35deb22ee7ae07e770ee9707527240588d94f1904e', [
        '3fe7286abde5f03943d5777020259626', 'e3380fdeb5021bb9880468e48fd2c4e8',
        '8fabb5be7fe27781bde5f07211833b71', '3fe7286abde5f03943d5777020259626',
        '5e841253dcdb95e1048bc6e7b27d6444', '2b106984310c19c08e8f2bf4215772a6',
        '3fe7286abde5f03943d5777020259626', 'f98611694028df5ce0ba48fcdb7a7dd5',
    ]],
    [192, 'cbc', '2bb34304f2a886a672c82b1c2d15cb672fef4fd361a918bbfdbc331ed9f30263', [
        '0060bffe46834bb8da5cf9a61ff220ae', '6d39f972610a0d389a2e024a1848c762',
        '313e06cc5a923aa9edab17cc7e3f4cfa', 'caf031926e23ee08604fb6ee1c2320a7',
        'd1cf2569a17acba03f403c9384eec046', '763993202fc512d6ddd461e5f5865fd9',
        'e8d39ba5d011e1195cfd89135a17c19f', '29ce3b07b0f78237261b05877dd0adf9',
    ]],
    [256, 'ecb', '6187bf8705cb1cf7a32a1de38c7253dbb10b728f69bbe2e803fef4eb716bd38d', [
        '9f3b7504926f8bd36e3118e903a4cd4a', '940afa3663feacb1ae12bb5cf805f9d0',
        '17cb0adcef249c21066eccbfccf5d07a', '9f3b7504926f8bd36e3118e903a4cd4a',
        '19ed7417ea83f3aba4d05d1ed4b7cda7', '94c8e9b99520e4b618ebfd8441e0a015',
        '9f3b7504926f8bd36e3118e903a4cd4a', '1caa1da96e25b1ca52395bab6c7ecea4',
    ]],
    [256, 'cbc', '57ef147a63fc867dbd5ee8affab11888ff036d100f3c61d1688e6cc26992e36f', [
        '5a6e045708fb7196f02e553d02c3a692', '4e5d648db1ec3f92079aa7d17f4e236c',
        'f02084e3799478901c2d8a10627c818b', 'cb61fe87563e28afa74123e3dd738cc1',
        'a19a4558d202030337d31ebfd65803f6', 'de5082955d5c006a31351fef89df5855',
        'fef139122488d4d639ff2492bd5da2b0', '976c225045e737f631f57c9a92e582e9',
    ]],
] as const;

function finishAesChunks(state: crypto.Cipheriv | crypto.Decipheriv, input: Uint8Array): Buffer {
    const chunks: Buffer[] = [];
    let offset = 0;
    for (const boundary of [1, 15, 16, 17, 31, 32, input.byteLength]) {
        if (boundary <= offset || boundary > input.byteLength) continue;
        chunks.push(state.update(input.subarray(offset, boundary)));
        offset = boundary;
    }
    chunks.push(state.final());
    return Buffer.concat(chunks);
}

function assertAesFinalized(state: crypto.Cipheriv | crypto.Decipheriv): void {
    throws(() => state.update(Buffer.alloc(0)), /unsupported state/i);
    throws(() => state.final(), { code: 'ERR_CRYPTO_INVALID_STATE' });
    throws(() => state.setAutoPadding(false), { code: 'ERR_CRYPTO_INVALID_STATE' });
}

Deno.test('crypto: chunked AES matches Node padded/raw vectors and snapshots its IV', () => {
    for (const [bits, mode, rawHex, tails] of aesVectors) {
        const algorithm = `aes-${bits}-${mode}`;
        const key = aesKey.subarray(0, bits / 8);
        for (const padding of [true, false]) {
            for (let index = 0; index < aesLengths.length; index++) {
                const length = aesLengths[index];
                if (!padding && length % 16 !== 0) continue;
                const expected = rawHex.slice(0, Math.floor(length / 16) * 32) + (padding ? tails[index] : '');
                const iv = mode === 'cbc' ? Buffer.from(aesIv) : null;
                const cipher = crypto.createCipheriv(algorithm, key, iv);
                if (!padding) cipher.setAutoPadding(false);
                iv?.fill(0);
                strictEqual(finishAesChunks(cipher, aesPlaintext.subarray(0, length)).toString('hex'), expected,
                    `${algorithm}/${length}/${padding}: encrypt`);

                const decryptIv = mode === 'cbc' ? Buffer.from(aesIv) : null;
                const decipher = crypto.createDecipheriv(algorithm, key, decryptIv);
                if (!padding) decipher.setAutoPadding(false);
                decryptIv?.fill(0);
                strictEqual(finishAesChunks(decipher, Buffer.from(expected, 'hex')).toString('hex'),
                    aesPlaintext.subarray(0, length).toString('hex'), `${algorithm}/${length}/${padding}: decrypt`);
            }
        }
    }
});

Deno.test('crypto: AES updates emit whole blocks and padded decipher retains the final block', () => {
    for (const [bits, mode, rawHex, tails] of aesVectors) {
        const algorithm = `aes-${bits}-${mode}`;
        const key = aesKey.subarray(0, bits / 8);
        const iv = mode === 'cbc' ? aesIv : null;
        const wholeBlocks = crypto.createCipheriv(algorithm, key, iv);
        strictEqual(wholeBlocks.update(aesPlaintext.subarray(0, 32), undefined, 'hex'), rawHex, algorithm);
        strictEqual(wholeBlocks.update(aesPlaintext.subarray(32)).byteLength, 0, algorithm);
        strictEqual(wholeBlocks.final('hex'), tails[7], algorithm);
        for (const padding of [true, false]) {
            const cipher = crypto.createCipheriv(algorithm, key, iv).setAutoPadding(padding);
            strictEqual(cipher.update(aesPlaintext.subarray(0, 15)).byteLength, 0, algorithm);
            strictEqual(cipher.update(aesPlaintext.subarray(15, 16)).toString('hex'), rawHex.slice(0, 32), algorithm);
            strictEqual(cipher.update(new Uint8Array(aesPlaintext.subarray(16, 32)), undefined, 'hex'), rawHex.slice(32), algorithm);
            strictEqual(cipher.final('hex'), padding ? tails[6] : '', algorithm);
            assertAesFinalized(cipher);

            const decipher = crypto.createDecipheriv(algorithm, key, iv).setAutoPadding(padding);
            const encrypted = Buffer.from(rawHex + (padding ? tails[6] : ''), 'hex');
            for (let offset = 0; offset < encrypted.byteLength; offset += 16) {
                const expectedOffset = padding ? offset - 16 : offset;
                strictEqual(decipher.update(encrypted.subarray(offset, offset + 16), undefined, 'hex'),
                    expectedOffset < 0 ? '' : aesPlaintext.subarray(expectedOffset, expectedOffset + 16).toString('hex'),
                    `${algorithm}/${padding}/${offset}`);
            }
            strictEqual(decipher.final('hex'), '', algorithm);
            assertAesFinalized(decipher);
        }
    }
});

Deno.test('crypto: AES bad padding fails only at final and leaves decipher finalized', () => {
    for (const [bits, mode, rawHex] of aesVectors) {
        const algorithm = `aes-${bits}-${mode}`;
        const decipher = crypto.createDecipheriv(algorithm, aesKey.subarray(0, bits / 8), mode === 'cbc' ? aesIv : null);
        // The oracle's raw plaintext ends in 0x12, which cannot be PKCS#7 padding.
        strictEqual(decipher.update(Buffer.from(rawHex, 'hex')).toString('hex'), aesPlaintext.subarray(0, 16).toString('hex'), algorithm);
        throws(() => decipher.final(), { code: 'ERR_OSSL_BAD_DECRYPT' });
        assertAesFinalized(decipher);
    }
});
