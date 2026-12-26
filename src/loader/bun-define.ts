import computeSourceMap from '../../cts/deps/sucrase/src/computeSourceMap';
import { getSucraseContext } from '../../cts/deps/sucrase/src/context';
import identifyShadowedGlobals from '../../cts/deps/sucrase/src/identifyShadowedGlobals';
import { parse } from '../../cts/deps/sucrase/src/parser';
import { IdentifierRole, isTopLevelDeclaration, type Token } from '../../cts/deps/sucrase/src/parser/tokenizer';
import { ContextualKeyword } from '../../cts/deps/sucrase/src/parser/tokenizer/keywords';
import { TokenType } from '../../cts/deps/sucrase/src/parser/tokenizer/types';
import { getStringValue } from '../../cts/deps/sucrase/src/util/getLiteralName';
import type { TransformHook } from '../../cts/src/load/providers';
import { PayloadKind } from '../../cts/src/model/module';
import { isBunSpecifier } from '../../cts/src/resolve/bun-specifier';
import { extractImportRequestsFromFile } from '../../cts/src/scan';
import { composeSourceMaps } from '../../cts/src/source/source-map';
import { moduleExtension } from '../../cts/src/utils/path';

const algorithm = import.meta.use('algorithm');
const engine = import.meta.use('engine');

interface DefineNode {
    value?: string;
    children: Map<string, DefineNode>;
}

const IDENTIFIER = /^[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*$/u;

function constantSource(value: unknown): string {
    if (Array.isArray(value)) return '[' + value.map(constantSource).join(',') + ']';
    if (value !== null && typeof value === 'object') {
        return '{' + Object.entries(value).map(([name, entry]) =>
            '[' + JSON.stringify(name) + ']:' + constantSource(entry),
        ).join(',') + '}';
    }
    if (Object.is(value, -0)) return '-0';
    if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('Invalid number');
    return JSON.stringify(value);
}

function parseConstant(key: string, raw: string): string {
    const literal = raw.trim();
    if (literal === 'undefined') return 'void 0';
    try {
        if (/^'(?:[^'\\\r\n]|\\.)*'$/.test(literal)) {
            return JSON.stringify(getStringValue(literal, { start: 0, end: literal.length }));
        }
        return constantSource(JSON.parse(literal));
    } catch {
        throw new TypeError('Invalid define value for "' + key + '": expected JSON, a quoted string or undefined');
    }
}

function compileDefines(defines: Readonly<Record<string, string>>): Map<string, DefineNode> {
    const root: DefineNode = { children: new Map() };
    for (const [key, raw] of Object.entries(defines)) {
        const segments = key.split('.');
        if (segments.some(segment => !IDENTIFIER.test(segment)) ||
            (segments[0] === 'import' && segments[1] !== 'meta')) {
            throw new TypeError('Invalid define key "' + key + '": expected a dotted identifier');
        }
        let node = root;
        for (const segment of segments) {
            let child = node.children.get(segment);
            if (!child) {
                child = { children: new Map() };
                node.children.set(segment, child);
            }
            node = child;
        }
        node.value = parseConstant(key, raw);
    }
    return root.children;
}

function findBindings(source: string, tokens: Token[]): Set<string> {
    const bindings = new Set<string>();
    let typeOnly = false;
    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];
        if (token.type === TokenType._import) {
            const next = tokens[index + 1];
            typeOnly = next?.contextualKeyword === ContextualKeyword._type &&
                next.identifierRole !== IdentifierRole.ImportDeclaration;
        }
        if (!token.isType && isTopLevelDeclaration(token) &&
            !(typeOnly && token.identifierRole === IdentifierRole.ImportDeclaration)) {
            bindings.add(source.slice(token.start, token.end));
        }
    }
    return bindings;
}

const testNames = new Set([
    'test', 'it', 'xtest', 'xit', 'describe', 'xdescribe', 'beforeEach', 'afterEach',
    'beforeAll', 'afterAll', 'expect', 'expectTypeOf', 'jest', 'vi',
]);

export const bunTestImports: TransformHook = (input, location, next) => {
    const { specPath, lang } = location;
    if (location.payloadKind !== PayloadKind.JavaScript || !specPath.startsWith('file:')) return next();
    const source = typeof input.source === 'string' ? input.source : engine.decodeString(input.source);
    if (!/\b(?:x?(?:test|it|describe)|(?:before|after)(?:Each|All)|expect(?:TypeOf)?|jest|vi)\b/.test(source)) return next();
    const language = lang ?? moduleExtension(location.localPath ?? specPath).slice(1);
    const file = parse(source, language === 'tsx' || language === 'jsx', /^(?:[cm]?ts|tsx)$/.test(language), false);
    if (extractImportRequestsFromFile(source, file).some(request => request.specifier === 'bun:test')) return next();
    const bindings = findBindings(source, file.tokens);
    const names = new Set<string>();
    for (const token of file.tokens) {
        if (token.type !== TokenType.name || token.isType ||
            (token.identifierRole !== IdentifierRole.Access && token.identifierRole !== IdentifierRole.ObjectShorthand)) continue;
        const name = source.slice(token.start, token.end);
        if (testNames.has(name) && !bindings.has(name)) names.add(name);
    }
    if (!names.size) return next();
    return next({ ...input, source: source + `\n;import {${[...names].join(',')}} from 'bun:test';\n` });
};

function findDefine(source: string, tokens: Token[], index: number, root: DefineNode) {
    let node = root;
    let end = index;
    let value = root.value;
    let cursor = index + 1;
    while (node.children.size) {
        const separator = tokens[cursor];
        const key = tokens[cursor + 1];
        let name: string;
        if (separator?.type === TokenType.dot && key?.type === TokenType.name) {
            name = source.slice(key.start, key.end);
            cursor += 2;
        } else if (separator?.type === TokenType.bracketL && key?.type === TokenType.string &&
            tokens[cursor + 2]?.type === TokenType.bracketR) {
            name = getStringValue(source, key);
            cursor += 3;
        } else break;
        const child = node.children.get(name);
        if (!child) break;
        node = child;
        if (node.value !== undefined) {
            end = cursor - 1;
            value = node.value;
        }
    }
    if (value === undefined) return;
    const previous = tokens[index - 1]?.type;
    const following = tokens[end + 1]?.type;
    if (end !== index && (previous === TokenType._delete || previous === TokenType.preIncDec ||
        following === TokenType.postIncDec || (following & TokenType.IS_ASSIGN) !== 0)) return;
    if (following === TokenType.colon && end === index &&
        (index === 0 || previous === TokenType.semi || previous === TokenType.braceL ||
        previous === TokenType.braceR || previous === TokenType.parenR)) return;
    return { end, value };
}

export function bunDefineTransform(defines: Readonly<Record<string, string>>): TransformHook {
    const roots = compileDefines(defines);
    const names = Array.from(roots.keys());
    const needles = names.map(name => engine.encodeString(name));
    return (input, location, next) => {
        const { payloadKind, specPath } = location;
        if (payloadKind !== PayloadKind.JavaScript || isBunSpecifier(specPath) ||
            specPath.startsWith('node:') || specPath.startsWith('bun-internal:') ||
            specPath.startsWith('ctsview:') || specPath.startsWith('pack:')) return next();
        const raw = input.source;
        if (typeof raw === 'string' ? !names.some(name => raw.includes(name)) :
            !needles.some(needle => algorithm.bytesIndexOf(raw, needle) !== -1) || !algorithm.bytesIsUtf8(raw)) return next();
        const source = typeof raw === 'string' ? raw : engine.decodeString(raw);
        const language = location.lang?.toLowerCase() ?? moduleExtension(location.localPath ?? specPath).slice(1);
        const sourceMapOptions = { compiledFilename: specPath };
        const { tokenProcessor, scopes } = getSucraseContext(source, {
            transforms: [], keepUnusedImports: true, sourceMapOptions,
        }, {
            isJSXEnabled: language === 'jsx' || language === 'tsx',
            isTypeScriptEnabled: ['ts', 'tsx', 'mts', 'cts'].includes(language),
            isFlowEnabled: false,
        });
        const { tokens } = tokenProcessor;
        const bindings = findBindings(source, tokens);
        identifyShadowedGlobals(tokenProcessor, scopes, names);
        let changed = false;
        for (let index = 0; index < tokens.length; index++) {
            const token = tokens[index];
            if (token.type !== TokenType.name || token.isType || token.shadowsGlobal) continue;
            const shorthand = token.identifierRole === IdentifierRole.ObjectShorthand;
            const name = source.slice(token.start, token.end);
            const root = roots.get(name);
            if (!root || bindings.has(name)) continue;
            if (token.identifierRole !== IdentifierRole.Access && !shorthand &&
                !(name === 'import' && tokens[index + 1]?.type === TokenType.dot &&
                tokens[index + 1].subscriptStartIndex === null)) continue;
            const match = findDefine(source, tokens, index, root);
            if (!match) continue;
            if (!changed) tokenProcessor.reset();
            changed = true;
            while (tokenProcessor.currentIndex() < index) tokenProcessor.copyToken();
            const key = shorthand ? '[' + JSON.stringify(name) + ']:' : '';
            tokenProcessor.replaceToken(key + '(' + match.value + ')');
            while (tokenProcessor.currentIndex() <= match.end) tokenProcessor.removeInitialToken();
            index = match.end;
        }
        if (!changed) return next();
        while (!tokenProcessor.isAtEnd()) tokenProcessor.copyToken();
        const { code, mappings } = tokenProcessor.finish();
        if (!mappings) throw new Error('Missing source map for define transformation');
        const sourceMap = computeSourceMap({ code, mappings }, specPath, sourceMapOptions, source, tokens);
        return next({
            source: code,
            sourceMap: input.sourceMap ? composeSourceMaps(sourceMap, input.sourceMap) : sourceMap,
        });
    };
}
