import { notStrictEqual, strictEqual } from 'node:assert';
import type { SourceLoader } from '../../cts/src/load/providers.ts';
import { V4Runtime } from '../../cts/src/runtime/v4.ts';

const specPaths: string[] = [];
const loader: SourceLoader = {
    resolve(specifier) { throw new Error('Unexpected resolution: ' + specifier); },
    async resolveAsync(specifier) { throw new Error('Unexpected resolution: ' + specifier); },
    loadSync(location) { throw new Error('Unexpected load: ' + location.specPath); },
    async load(location) { throw new Error('Unexpected load: ' + location.specPath); },
    transform(input, location) {
        specPaths.push(location.specPath);
        return input;
    },
};

Deno.test('cts runtime: overlapping requireSource identities remain isolated across runtimes', () => {
    const firstRuntime = new V4Runtime({ loader });
    const secondRuntime = new V4Runtime({ loader });
    const specifier = 'file:///virtual/shared-module-compile.js';
    const options = { localPath: '/virtual/shared-module-compile.js', moduleId: 'shared-module-id' };
    try {
        const first = firstRuntime.requireSource(
            'export const marker = "first"; export const id = module.id;',
            specifier,
            options,
        ) as { marker: string; id: string };
        const second = secondRuntime.requireSource(
            'export const marker = "second"; export const id = module.id;',
            specifier,
            options,
        ) as { marker: string; id: string };

        strictEqual(first.id, 'shared-module-id');
        strictEqual(second.id, 'shared-module-id');
        strictEqual(first.marker, 'first');
        strictEqual(second.marker, 'second');
        strictEqual(specPaths.length, 2);
        notStrictEqual(specPaths[0], specPaths[1]);
    } finally {
        firstRuntime.dispose();
        secondRuntime.dispose();
    }
});
