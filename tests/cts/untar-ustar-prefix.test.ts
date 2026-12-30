/**
 * unTarGz must honor ustar prefix (and GNU/pax long names). Name field alone
 * is ≤100 bytes — packages like monaco-editor use prefix for deep paths.
 */
import { deepStrictEqual, ok, strictEqual } from 'node:assert';

const zlib = import.meta.use('zlib');
const algorithm = import.meta.use('algorithm');

// Minimal ustar header builder (512 bytes).
function ustarHeader(opts: {
    name: string;
    prefix?: string;
    size: number;
    type?: string;
    mode?: number;
}): Uint8Array {
    const h = new Uint8Array(512);
    const put = (off: number, s: string, len: number) => {
        for (let i = 0; i < Math.min(s.length, len); i++) h[off + i] = s.charCodeAt(i);
    };
    const putOct = (off: number, n: number, len: number) => {
        const s = n.toString(8).padStart(len - 1, '0');
        put(off, s, len - 1);
    };
    put(0, opts.name, 100);
    putOct(100, opts.mode ?? 0o644, 8);
    putOct(108, 0, 8); // uid
    putOct(116, 0, 8); // gid
    putOct(124, opts.size, 12);
    putOct(136, 0, 12); // mtime
    put(156, opts.type ?? '0', 1);
    put(257, 'ustar\0', 6);
    put(263, '00', 2);
    if (opts.prefix) put(345, opts.prefix, 155);
    // checksum: sum of header with checksum field as spaces
    put(148, '        ', 8);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += h[i]!;
    const cs = sum.toString(8).padStart(6, '0') + '\0 ';
    put(148, cs, 8);
    return h;
}

function buildUstarGz(entries: Array<{
    name: string;
    prefix?: string;
    body: string | Uint8Array;
    type?: string;
}>): Uint8Array {
    const parts: Uint8Array[] = [];
    for (const e of entries) {
        const body = typeof e.body === 'string' ? new TextEncoder().encode(e.body) : e.body;
        parts.push(ustarHeader({ name: e.name, prefix: e.prefix, size: body.byteLength, type: e.type }));
        const pad = (512 - (body.byteLength % 512)) % 512;
        parts.push(body);
        if (pad) parts.push(new Uint8Array(pad));
    }
    parts.push(new Uint8Array(1024)); // two zero blocks
    let total = 0;
    for (const p of parts) total += p.byteLength;
    const raw = new Uint8Array(total);
    let o = 0;
    for (const p of parts) {
        raw.set(p, o);
        o += p.byteLength;
    }
    return new Uint8Array(zlib.gzip(raw));
}

Deno.test('unTarGz: metadata names preserve byte spelling and apply once', async () => {
    // Dynamic import keeps test independent of cts path layout in stage binary.
    const { unTarGz } = await import('../../cts/src/utils/misc.ts');
    const prefix = 'package/esm/vs/editor/contrib/colorPicker/browser/standaloneColorPicker';
    const name = 'standaloneColorPickerWidget.js';
    ok(prefix.length + 1 + name.length > 100, 'fixture must need ustar prefix');

    const gz = buildUstarGz([
        { name: 'package.json', body: '{"name":"pkg"}' },
        { name, prefix, body: 'export const x = 1;\n' },
    ]);
    const files = unTarGz(gz);
    const paths = files.map((f) => f.path).sort();
    deepStrictEqual(paths, [
        `${prefix}/${name}`,
        'package.json',
    ].sort());
    const deep = files.find((f) => f.path.endsWith(name));
    ok(deep, 'deep file present');
    strictEqual(new TextDecoder().decode(deep!.content), 'export const x = 1;\n');

    const latinFiles = unTarGz(buildUstarGz([
        { name: 'file-\x80\xff', prefix: 'dir-\x81\x9f', body: new Uint8Array([0, 0x80, 0xff]) },
        { name: 'next', body: 'stable' },
    ]));
    strictEqual(latinFiles[0]!.path, 'dir-\x81\x9f/file-\x80\xff');
    deepStrictEqual([...latinFiles[0]!.content], [0, 0x80, 0xff]);
    strictEqual(latinFiles[0]!.content.buffer.byteLength, 3);
    latinFiles[0]!.content[0] = 65;
    strictEqual(new TextDecoder().decode(latinFiles[1]!.content), 'stable');

    const longName = 'package/' + 'directory/'.repeat(14000) + 'file-\x80\xff.js';
    for (const type of ['L', 'x', 'x-no-newline', 'x-embedded-nul']) {
        const selectedName = type === 'x-embedded-nul' ? 'pax-\x80\0kept\xff' : longName;
        let metadata = selectedName + '\0discarded';
        if (type !== 'L') {
            const record = 'path=' + selectedName + (type === 'x-no-newline' ? '' : '\n');
            let length = record.length + 2;
            while (String(length).length + 1 + record.length !== length) length = String(length).length + 1 + record.length;
            metadata = '10 note=x\n' + length + ' ' + record;
        }
        const entries = unTarGz(buildUstarGz([
            { name: 'metadata', type: type === 'L' ? 'L' : 'x', body: algorithm.latin1EncodeLoose(metadata) },
            { name: 'short', body: 'payload' },
            { name: 'following', body: 'stable' },
        ]));
        deepStrictEqual(entries.map(entry => entry.path), [selectedName, 'following'], type);
        strictEqual(new TextDecoder().decode(entries[0]!.content), 'payload', type);
        strictEqual(entries[0]!.content.buffer.byteLength, 7, type);
        strictEqual(new TextDecoder().decode(entries[1]!.content), 'stable', type);
    }
});
