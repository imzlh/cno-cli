import { ok } from 'node:assert';
import { err, ErrorKind, isResolutionMiss } from '../../cts/src/errors.ts';

Deno.test('cts isResolutionMiss: only ModuleNotFound/FileNotFound/MODULE_NOT_FOUND/ENOENT', () => {
    ok(isResolutionMiss(err(ErrorKind.ModuleNotFound, 'Cannot find module x')));
    ok(isResolutionMiss(err(ErrorKind.FileNotFound, 'File not found: x')));
    const codeOnly = new Error('missing');
    Reflect.set(codeOnly, 'code', 'MODULE_NOT_FOUND');
    ok(isResolutionMiss(codeOnly));
    const enoent = new Error('enoent');
    Reflect.set(enoent, 'code', 'ENOENT');
    ok(isResolutionMiss(enoent));

    ok(!isResolutionMiss(err(ErrorKind.ProtocolDisabled, 'Protocol "https:" is disabled')));
    ok(!isResolutionMiss(err(ErrorKind.NetworkError, 'fetch failed')));
    ok(!isResolutionMiss(err(ErrorKind.LockFrozen, 'Module not in lock')));
    ok(!isResolutionMiss(err(ErrorKind.InvalidSpecifier, 'bad')));
    ok(!isResolutionMiss(err(ErrorKind.PermissionError, 'EACCES')));
    ok(!isResolutionMiss(err(ErrorKind.VersionNotFound, 'no version')));
    ok(!isResolutionMiss(new Error('plain')));
    ok(!isResolutionMiss('string'));
});
