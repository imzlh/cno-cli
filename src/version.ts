import pkg from '../package.json' with { type: 'json' };

export const version: string = pkg.version;

declare const __CTS_COMPILER_REVISION__: string;

export const compilerRevision = typeof __CTS_COMPILER_REVISION__ === 'string'
    ? __CTS_COMPILER_REVISION__ : undefined;
