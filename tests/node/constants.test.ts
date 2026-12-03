import { ok, strictEqual } from 'node:assert';
import constants, { fs, signals } from 'node:constants';
import * as fsMod from 'node:fs';
import * as cryptoMod from 'node:crypto';
import * as osMod from 'node:os';
import * as zlibMod from 'node:zlib';

Deno.test('constants: frozen aggregate preserves flattened values and namespace identities', () => {
    strictEqual(constants.O_RDONLY, fsMod.constants.O_RDONLY);
    strictEqual(constants.RSA_PKCS1_PADDING, cryptoMod.constants.RSA_PKCS1_PADDING);
    strictEqual(constants.Z_BEST_COMPRESSION, zlibMod.constants.Z_BEST_COMPRESSION);
    strictEqual(constants.SIGTERM, osMod.constants.signals.SIGTERM);
    strictEqual(constants.EACCES, osMod.constants.errno.EACCES);
    strictEqual(fs, constants.fs);
    strictEqual(signals, constants.signals);
    ok(Object.isFrozen(constants));
});
