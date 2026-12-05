import { ok, strictEqual, throws } from 'node:assert';
import { SourceCacheMode, type SourceLoader, type SourceLocation } from '../../../cts/src/load/providers.ts';
import { PayloadKind } from '../../../cts/src/model/module.ts';
import { V4Runtime } from '../../../cts/src/runtime/v4.ts';

interface FixtureSource {
    readonly source: string;
    readonly payloadKind?: PayloadKind;
    readonly localPath?: string;
}

function fixture(sources: Record<string, FixtureSource>): V4Runtime {
    const resolve = (specifier: string): SourceLocation => {
        const entry = sources[specifier];
        if (!entry) throw new Error(`Missing fixture source: ${specifier}`);
        return { specPath: specifier, localPath: entry.localPath ?? `/virtual/${specifier}`,
            payloadKind: entry.payloadKind ?? PayloadKind.JavaScript };
    };
    const load = (location: SourceLocation) => {
        const entry = sources[location.specPath]!;
        return {
            source: entry.source,
            descriptor: { payloadKind: location.payloadKind, sourceDigest: entry.source },
            cacheMode: SourceCacheMode.Runtime,
        };
    };
    const loader: SourceLoader = {
        resolve,
        resolveAsync: async specifier => resolve(specifier),
        loadSync: load,
        load: async location => load(location),
        transform: input => input,
    };
    return new V4Runtime({ loader });
}

Deno.test('cts unified cycle keeps one body execution and the initialized result', async () => {
    const runtime = fixture({
        'cycle:a': { source: `
            const initial = module.exports;
            exports.runs = 1;
            const peer = require('cycle:b');
            export const value = 'a';
            export const sameResult = peer.parent === initial;
            export const lexicalResult = () => module.exports;
        ` },
        'cycle:b': { source: `
            export const parent = require('cycle:a');
            export const read = () => parent.runs;
        ` },
    });
    try {
        const result = runtime.require('cycle:a', 'fixture:root') as Record<string, unknown>;
        const namespace = await runtime.import('cycle:a', 'fixture:root');
        strictEqual(result, namespace);
        strictEqual(namespace.sameResult, true);
        strictEqual(namespace.runs, 1);
        strictEqual(namespace.value, 'a');
        const lexicalResult = namespace.lexicalResult as () => { runs: number };
        strictEqual(lexicalResult().runs, 1);
        ok(lexicalResult() !== namespace);
        strictEqual(runtime.graph.records().length, 2);
    } finally {
        runtime.dispose();
    }
});

Deno.test('cts unified identities keep explicit payload views independent', async () => {
    const localPath = '/virtual/shared-payload';
    const runtime = fixture({
        'view:json': { source: '{"answer":42}', payloadKind: PayloadKind.Json, localPath },
        'view:text': { source: '{"answer":42}', payloadKind: PayloadKind.Text, localPath },
    });
    try {
        const json = runtime.require('view:json', 'fixture:root') as { answer: number };
        const text = runtime.require('view:text', 'fixture:root') as { default: string };
        strictEqual(json.answer, 42);
        strictEqual((await runtime.import('view:json', 'fixture:root')).default, json);
        strictEqual(text.default, '{"answer":42}');
        strictEqual(runtime.require('view:json', 'fixture:root'), json);
        strictEqual(runtime.require('view:text', 'fixture:root'), text);
        strictEqual(runtime.graph.records().length, 2);
    } finally {
        runtime.dispose();
    }
});

Deno.test('cts unified require rejects async graphs while imports share evaluation', async () => {
    const runtime = fixture({
        'async:entry': { source: `
            await Promise.resolve();
            export const value = 42;
        ` },
    });
    try {
        throws(() => runtime.require('async:entry', 'fixture:root'), { code: 'ERR_REQUIRE_ASYNC_MODULE' });
        const [first, second] = await Promise.all([
            runtime.import('async:entry', 'fixture:root'),
            runtime.import('async:entry', 'fixture:root'),
        ]);
        strictEqual(first, second);
        strictEqual(first.value, 42);
        strictEqual(runtime.require('async:entry', 'fixture:root'), first);
    } finally {
        runtime.dispose();
    }
});
