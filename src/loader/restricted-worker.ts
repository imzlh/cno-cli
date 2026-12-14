import { resolveObjectURLBytes } from '../../cno/src/webapi/object-url';
import { ErrorKind } from '../../cts/src/errors';
import { SourceCacheMode, type SourceLoader, type SourceLocation, type SourceSnapshot } from '../../cts/src/load/providers';
import { PayloadKind } from '../../cts/src/model/module';
import { resolveBlobPayloadAsync, type BlobPayload } from '../../cts/src/resolve/protocols/blob';
import { resolveDataPayload } from '../../cts/src/resolve/protocols/data';
import { mimeToExt } from '../../cts/src/resolve/protocols/payload';
import { dispatchLoadEvent } from '../../cts/src/runtime/event-mux';
import { installEngineHooksV4 } from '../../cts/src/runtime/hooks-v4';
import { V4Runtime } from '../../cts/src/runtime/v4';
import { schemeId } from '../../cts/src/utils/path';
import { CHANNEL_MAIN_SCRIPT, publishChannel } from '../channels';

const worker = import.meta.use('worker');
const crypto = import.meta.use('crypto');

function resolve(specPath: string): SourceLocation {
    const scheme = schemeId(specPath);
    if (scheme === 'blob' || scheme === 'data') {
        return { specPath: scheme + specPath.slice(4), payloadKind: PayloadKind.JavaScript };
    }
    const permission = /^(?:https?|npm|jsr):/i.test(specPath) ? 'import' : 'read';
    const error = new Deno.errors.NotCapable(`Requires ${permission} access to import ${specPath}`);
    error.kind = ErrorKind.PermissionError;
    throw error;
}

function snapshot({ type, bytes }: BlobPayload): SourceSnapshot {
    const lang = mimeToExt(type || 'application/javascript').slice(1);
    if (lang !== 'js' && lang !== 'ts' && lang !== 'jsx' && lang !== 'tsx') {
        throw new TypeError(`Unsupported worker module type: ${type}`);
    }
    return {
        source: bytes,
        descriptor: { payloadKind: PayloadKind.JavaScript, lang, sourceDigest: crypto.hexEncode(crypto.sha256(bytes)) },
        cacheMode: SourceCacheMode.Runtime,
    };
}

const loader: SourceLoader = {
    resolve,
    async resolveAsync(specifier) { return resolve(specifier); },
    loadSync({ specPath }) {
        if (specPath.startsWith('data:')) return snapshot(resolveDataPayload(specPath));
        const payload = resolveObjectURLBytes(specPath);
        if (!payload) throw new TypeError(`Invalid object URL: ${specPath}`);
        return snapshot(payload);
    },
    async load(location) {
        if (location.specPath.startsWith('blob:')) return snapshot(await resolveBlobPayloadAsync(location.specPath));
        return this.loadSync(location);
    },
    transform(input) { return input; },
};

export async function runRestrictedWorker(entry: string): Promise<void> {
    await import('../../cno/src/webapi/index');
    await import('../../cno/src/deno/index');
    const runtime = new V4Runtime({ loader, nativeModules: false });
    installEngineHooksV4(runtime);
    publishChannel(CHANNEL_MAIN_SCRIPT, entry);
    worker.restrict();
    await runtime.evaluateEntry(entry, '');
    dispatchLoadEvent();
}
