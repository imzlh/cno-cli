import { TomlParser, TomlTemporalValue } from '../../cno/src/utils/toml';
import { ResolverSourceLoader } from '../../cts/src/load/adapter';
import type { SourceLocation, TransformInput } from '../../cts/src/load/providers';
import { PayloadKind } from '../../cts/src/model/module';
import type { LoaderApplication } from './application';

const engine = import.meta.use('engine');
const algorithm = import.meta.use('algorithm');

export function transformJsxCapture(
    context: Pick<LoaderApplication, 'loader' | 'transformer'>,
    bytes: Uint8Array,
    specPath: string,
    localPath: string,
    lang: 'tsx' | 'jsx',
): string | Uint8Array {
    const { source, sourceMap } = context.loader.transform({ source: bytes }, {
        specPath, localPath, lang, payloadKind: PayloadKind.JavaScript,
    });
    if (typeof source !== 'string') {
        const captured = context.transformer.transformCaptureBytes(source, localPath, lang, specPath, sourceMap);
        if (captured) return captured.code;
    }
    const text = typeof source === 'string' ? source : engine.decodeString(source);
    return context.transformer.transformCapture(text, localPath, lang, specPath, sourceMap).code;
}

function tomlLiteral(value: unknown): string {
    if (value instanceof TomlTemporalValue) return JSON.stringify(value.toString());
    if (typeof value === 'number') {
        if (Number.isNaN(value)) return '(0/0)';
        if (!Number.isFinite(value)) return value < 0 ? '(-1/0)' : '(1/0)';
        if (Object.is(value, -0)) return '-0';
    }
    if (Array.isArray(value)) return '[' + value.map(tomlLiteral).join(',') + ']';
    if (value !== null && typeof value === 'object') {
        return '{' + Object.entries(value).map(([name, item]) =>
            '[' + JSON.stringify(name) + ']:' + tomlLiteral(item),
        ).join(',') + '}';
    }
    return JSON.stringify(value);
}

function tomlModuleSource(source: string | Uint8Array, specPath: string): string {
    try {
        if (typeof source !== 'string' && !algorithm.bytesIsUtf8(source)) throw new SyntaxError('Invalid UTF-8 byte sequence');
        const document = new TomlParser(typeof source === 'string' ? source : engine.decodeString(source)).parse();
        const lines = ['const data=' + tomlLiteral(document) + ';export default data;'];
        for (const key of Object.keys(document)) {
            if (key === 'default') continue;
            const name = JSON.stringify(key);
            const binding = 'field' + lines.length;
            lines.push('const ' + binding + '=data[' + name + '];export {' + binding + ' as ' + name + '};');
        }
        return lines.join('\n');
    } catch (error) {
        throw new SyntaxError(specPath + ': ' + (error instanceof Error ? error.message : String(error)), { cause: error });
    }
}

export class BunSourceLoader extends ResolverSourceLoader {
    override get cacheKey(): string | undefined {
        const base = super.cacheKey;
        return base === undefined ? undefined : base + ':bun-loaders-v3';
    }

    override transform(input: TransformInput, location: SourceLocation): TransformInput {
        if (location.payloadKind === PayloadKind.JavaScript &&
            (location.specPath.startsWith('file:') || location.specPath.startsWith('npm:'))) {
            if (location.lang === 'file') {
                return { source: 'export const __esModule=true;export default import.meta.filename;' };
            }
            if (location.lang === 'toml') {
                return super.transform({ source: tomlModuleSource(input.source, location.specPath) }, { ...location, lang: 'js' });
            }
        }
        return super.transform(input, location);
    }
}
