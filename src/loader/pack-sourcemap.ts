import { parse } from '../../cts/deps/sucrase/src/parser';

const ANNOTATION = /^\/[/*][#@][ \t]*sourceMappingURL=/;
const LINE_END = /[\r\n\u2028\u2029]/;

export interface StripResult {
    text: string;
    /** Number of annotations removed; 0 means the text was already clean. */
    removed: number;
}

/** Remove map annotations only from real comments, retaining token boundaries and lines. */
export function stripSourceMappingURL(text: string, lang: string): StripResult {
    if (text.indexOf('sourceMappingURL') === -1) return { text, removed: 0 };

    const isTypeScript = lang === 'ts' || lang === 'tsx' || lang === 'mts' || lang === 'cts';
    const { tokens } = parse(text, lang === 'jsx' || lang === 'tsx', isTypeScript, false);
    const parts: string[] = [];
    let removed = 0;
    let copied = 0;
    let position = 0;
    if (text.startsWith('#!')) {
        while (position < text.length && !LINE_END.test(text[position]!)) position++;
    }
    for (const token of tokens) {
        while (position < token.start) {
            const start = position++;
            if (text[start] !== '/') continue;
            if (text[position] === '/') {
                position++;
                while (position < token.start && !LINE_END.test(text[position]!)) position++;
            } else if (text[position] === '*') {
                position = text.indexOf('*/', position + 1) + 2;
            } else {
                continue;
            }
            const comment = text.slice(start, position);
            if (!ANNOTATION.test(comment)) continue;
            parts.push(text.slice(copied, start), ' ', comment.replace(/[^\r\n\u2028\u2029]/g, ''));
            copied = position;
            removed++;
        }
        position = Math.max(position, token.end);
    }
    if (removed === 0) return { text, removed };
    parts.push(text.slice(copied));
    return { text: parts.join(''), removed };
}
