const require = (value) => `local:${value}`;
const module = { exports: 'local-module' };
const exports = 'local-exports';
const __filename = 'local-file';
const __dirname = 'local-dir';

export const values = [require('value'), module.exports, exports, __filename, __dirname];
