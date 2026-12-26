import { parse } from '../../../cts/deps/sucrase/src/parser';
import { IdentifierRole } from '../../../cts/deps/sucrase/src/parser/tokenizer';
import { TokenType } from '../../../cts/deps/sucrase/src/parser/tokenizer/types';
import { getStringValue } from '../../../cts/deps/sucrase/src/util/getLiteralName';
import { PayloadKind } from '../../../cts/src/model/module';
import { Transformer } from '../../../cts/src/source/transform';
import { joinPaths, toFileUrl } from '../../../cts/src/utils/path';
import type { LoaderApplication } from '../../loader/application';

const engine = import.meta.use('engine');

function inlineJsxHelpers(code: string, filename: string, importSource: string): string {
    const { tokens } = parse(code, false, false, false);
    const text = (index: number) => code.slice(tokens[index].start, tokens[index].end);
    const helpers = new Map<string, string>();
    let index = 0;
    if (tokens[0].type === TokenType._const && /^_jsxFileName\d*$/.test(text(1)) &&
        tokens[3]?.type === TokenType.string && getStringValue(code, tokens[3]) === filename &&
        tokens[4]?.type === TokenType.semi) {
        helpers.set(text(1), text(3));
        index = 5;
    }
    while (tokens[index]?.type === TokenType._import && tokens[index + 1]?.type === TokenType.braceL) {
        const names = new Map<string, string>();
        let cursor = index + 2;
        while (tokens[cursor]?.identifierRole === IdentifierRole.ImportAccess &&
            tokens[cursor + 2]?.identifierRole === IdentifierRole.ImportDeclaration) {
            const name = text(cursor);
            if (!/^(?:jsx|jsxs|jsxDEV|Fragment|createElement)$/.test(name)) break;
            names.set(text(cursor + 2), name);
            cursor += 3;
            if (tokens[cursor]?.type !== TokenType.comma) break;
            cursor++;
        }
        if (!names.size || tokens[cursor]?.type !== TokenType.braceR ||
            tokens[cursor + 2]?.type !== TokenType.string || tokens[cursor + 3]?.type !== TokenType.semi) break;
        const specifier = getStringValue(code, tokens[cursor + 2]);
        const factory = specifier === importSource && names.size === 1 && names.values().next().value === 'createElement';
        if (!factory && specifier !== importSource + '/jsx-runtime' && specifier !== importSource + '/jsx-dev-runtime') break;
        for (const [binding, name] of names) {
            helpers.set(binding, '(0, globalThis.require(' + text(cursor + 2) + ').' + name + ')');
        }
        index = cursor + 4;
        if (!factory) break;
    }
    if (!index) return code;
    let start = tokens[index - 1].end;
    let result = '';
    for (; index < tokens.length; index++) {
        const token = tokens[index];
        if (token.identifierRole !== IdentifierRole.Access) continue;
        const helper = helpers.get(text(index));
        if (!helper) continue;
        result += code.slice(start, token.start) + helper;
        start = token.end;
    }
    return result + code.slice(start);
}

export function createReplTransform(application: LoaderApplication, cwd: string): (input: string) => string {
    const { config, loader, transformer } = application;
    if (!config.bun) {
        const plain = new Transformer({ sourceMaps: false });
        return input => plain.transform(input, '<repl>.ts');
    }
    const localPath = joinPaths(cwd, '<repl>.tsx');
    const specPath = toFileUrl(localPath);
    const location = { specPath, localPath, lang: 'tsx', payloadKind: PayloadKind.JavaScript };
    return input => {
        const { source, sourceMap } = loader.transform({ source: input }, location);
        const text = typeof source === 'string' ? source : engine.decodeString(source);
        const { code } = transformer.transformCapture(text, localPath, 'tsx', specPath, sourceMap);
        if (config.jsx === 'react' || !text.includes('<') || !code.includes('import') ||
            !parse(text, true, true, false).tokens.some(token => token.type === TokenType.jsxTagStart)) return code;
        return inlineJsxHelpers(code, specPath, config.jsxImportSource ?? 'react');
    };
}
