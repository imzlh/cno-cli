import { parse } from '../../cts/deps/sucrase/src/parser';
import { rejectNonUtf8 } from '../../cts/src/source/transform';

const engine = import.meta.use('engine');
const algorithm = import.meta.use('algorithm');

const ANNOTATION = /^\/[/*][#@][ \t]*sourceMappingURL=/;
const LINE_END = /[\r\n\u2028\u2029]/;
const ANNOTATION_BYTES = engine.encodeString('sourceMappingURL');

function isTypeScriptLanguage(lang: string): boolean {
    const normalized = lang.toLowerCase();
    return normalized === 'ts' || normalized === 'tsx' || normalized === 'mts' || normalized === 'cts';
}

interface AnnotationEdit {
    start: number;
    end: number;
    replacement: string;
}

export interface StripResult {
    text: string;
    /** Number of annotations removed; 0 means the text was already clean. */
    removed: number;
}

function annotationEdits(text: string, lang: string): AnnotationEdit[] {
    if (text.indexOf('sourceMappingURL') === -1) return [];

    const normalizedLang = lang.toLowerCase();
    const { tokens } = parse(text, normalizedLang === 'jsx' || normalizedLang === 'tsx', isTypeScriptLanguage(normalizedLang), false);
    const edits: AnnotationEdit[] = [];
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
            edits.push({ start, end: position, replacement: ' ' + comment.replace(/[^\r\n\u2028\u2029]/g, '') });
        }
        position = Math.max(position, token.end);
    }
    return edits;
}

function applyAnnotationEdits(text: string, edits: readonly AnnotationEdit[]): string {
    const parts: string[] = [];
    let copied = 0;
    for (const edit of edits) {
        parts.push(text.slice(copied, edit.start), edit.replacement);
        copied = edit.end;
    }
    if (edits.length === 0) return text;
    parts.push(text.slice(copied));
    return parts.join('');
}

/** Remove map annotations only from real comments, retaining token boundaries and lines. */
export function stripSourceMappingURL(text: string, lang: string): StripResult {
    const edits = annotationEdits(text, lang);
    return { text: applyAnnotationEdits(text, edits), removed: edits.length };
}

export function stripSourceMappingURLBytes(bytes: Uint8Array, lang: string, filename: string): { bytes: Uint8Array; removed: number } {
    if (algorithm.bytesIndexOf(bytes, ANNOTATION_BYTES) === -1) return { bytes, removed: 0 };
    const isTypeScript = isTypeScriptLanguage(lang);
    const validUtf8 = algorithm.bytesIsUtf8(bytes);
    if (isTypeScript && !validUtf8) rejectNonUtf8(bytes, filename);
    const text = engine.decodeString(bytes);
    const edits = annotationEdits(text, lang);
    if (edits.length === 0) return { bytes, removed: 0 };
    if (!validUtf8) {
        return { bytes: engine.encodeString(applyAnnotationEdits(text, edits)), removed: edits.length };
    }
    let codeOffset = 0;
    let byteOffset = 0;
    const byteOffsetAt = (end: number): number => {
        while (codeOffset < end) {
            const codePoint = text.codePointAt(codeOffset)!;
            codeOffset += codePoint > 0xffff ? 2 : 1;
            byteOffset += codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
        }
        return byteOffset;
    };
    const parts: Uint8Array[] = [];
    let copied = 0;
    for (const edit of edits) {
        parts.push(bytes.subarray(copied, byteOffsetAt(edit.start)), engine.encodeString(edit.replacement));
        copied = byteOffsetAt(edit.end);
    }
    parts.push(bytes.subarray(copied));
    return { bytes: algorithm.bytesConcat(parts), removed: edits.length };
}
