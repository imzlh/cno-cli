import { ok, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { runCno } from '../_helpers/cli-run';
import { withTempDir } from '../_helpers/temp.ts';

Deno.test({ name: 'cts runtime: data URL modules run through static and dynamic imports', timeout: 15000 }, async () => {
    await withTempDir('cts-data-url-runtime', async (root) => {
        const source = 'export const a = "a";\nexport enum A { A, B, C }\n';
        const dataUrl = `data:application/typescript;base64,${btoa(source)}`;
        const entry = join(root, 'main.ts');
        await Deno.writeTextFile(entry, `
            import * as stat from ${JSON.stringify(dataUrl)};
            import literal from "data:text/javascript,export%20default%2041#static";
            import json from "data:APPLICATION/JSON,%7B%22value%22%3A43%7D#static" with { type: "json" };
            import bytes from "data:application/octet-stream,%FF%00%80#static" with { type: "bytes" };
            const dyn = await import(${JSON.stringify(dataUrl)});
            const first = await import("data:text/javascript,export%20const%20value%20%3D%20%221sbdpwq%22%3B");
            const second = await import("data:text/javascript,export%20const%20value%20%3D%20%221vsdyz5%22%3B");
            const fragment = await import("data:text/javascript,export%20default%20%22a%23b?c%22#dynamic");
            const base64 = await import("data:TEXT/JAVASCRIPT; BASE64,ZXhwb3J0IGRlZmF1bHQgNDI%3D#dynamic");
            if (literal !== 41 || json.value !== 43) throw new Error("data fragment entered source");
            if (JSON.stringify([...bytes]) !== "[255,0,128]") throw new Error("data bytes were changed");
            if (fragment.default !== "a#b?c" || base64.default !== 42) throw new Error("data decoding failed");
            if (first.value !== "1sbdpwq" || second.value !== "1vsdyz5") throw new Error("data sources collided");
            console.log(stat.a, stat.A.C);
            console.log(dyn.a, dyn.A.B);
        `);

        for (let attempt = 0; attempt < 2; attempt++) {
            const result = await runCno(['run', '--no-lock', '--cache-dir', join(root, 'cache'), entry], root);
            strictEqual(result.code, 0, result.stderr);
            strictEqual(result.stdout.trim(), 'a 2\na 1');
        }
    });
});

Deno.test({ name: 'cts runtime: blob URL modules support TypeScript and relative-import failures', timeout: 15000 }, async () => {
    await withTempDir('cts-blob-url-runtime', async (root) => {
        const entry = join(root, 'main.ts');
        await Deno.writeTextFile(entry, `
            const tsUrl = URL.createObjectURL(new Blob([
                'export const a = "a";\\nexport enum A { A, B, C }\\n',
            ], { type: "application/typescript" }));
            const tsMod = await import(tsUrl);
            console.log(tsMod.a, tsMod.A.C);

            const relativeUrl = URL.createObjectURL(new Blob([
                'export { value } from "./dep.ts";\\n',
            ], { type: "application/javascript" }));
            try {
                await import(relativeUrl);
                console.log("relative-ok");
            } catch (error) {
                console.log(error instanceof Error, /Invalid object URL|invalid URL|Module not found/.test(error.message));
            }
        `);

        const result = await runCno(['run', entry], root);
        strictEqual(result.code, 0, result.stderr);
        strictEqual(result.stdout.trim(), [
            'a 2',
            'true true',
        ].join('\n'));
    });
});

Deno.test({ name: 'cts runtime: import attributes expose bytes and text module views', timeout: 15000 }, async () => {
    await withTempDir('cts-raw-imports', async (root) => {
        await Deno.writeTextFile(join(root, 'hello.ts'), `
            export function hello(): string {
                return "hello";
            }
        `);
        await Deno.writeTextFile(join(root, 'data.txt'), 'abc');
        const entry = join(root, 'main.ts');
        await Deno.writeTextFile(entry, `
            import { hello } from "./hello.ts";
            import helloBytes from "./hello.ts" with { type: "bytes" };
            import helloText from "./hello.ts" with { type: "text" };
            import dataBytes from "./data.txt" with { type: "bytes" };
            import dataText from "./data.txt" with { type: "text" };

            const { default: dynamicHelloBytes } = await import("./hello.ts", { with: { type: "bytes" } });
            const { default: dynamicHelloText } = await import("./hello.ts", { with: { type: "text" } });
            const { default: dynamicDataBytes } = await import("./data.txt", { with: { type: "bytes" } });
            const { default: dynamicDataText } = await import("./data.txt", { with: { type: "text" } });

            if (hello() !== "hello") throw new Error("source view failed");
            if (!(helloBytes instanceof Uint8Array) || helloBytes.length === 0) throw new Error("static TS bytes failed");
            if (!helloText.includes("function hello")) throw new Error("static TS text failed");
            if (!(dataBytes instanceof Uint8Array) || dataBytes.length !== 3) throw new Error("static text-file bytes failed");
            if (dataText !== "abc") throw new Error("static text-file text failed");
            if (!(dynamicHelloBytes instanceof Uint8Array) || dynamicHelloBytes.length === 0) throw new Error("dynamic TS bytes failed");
            if (!dynamicHelloText.includes("function hello")) throw new Error("dynamic TS text failed");
            if (!(dynamicDataBytes instanceof Uint8Array) || dynamicDataBytes.length !== 3) throw new Error("dynamic text-file bytes failed");
            if (dynamicDataText !== "abc") throw new Error("dynamic text-file text failed");
            console.log("raw-ok");
        `);

        const result = await runCno(['run', entry], root);
        strictEqual(result.code, 0, result.stderr);
        strictEqual(result.stdout.trim(), 'raw-ok');
    });
});

Deno.test({ name: 'cts runtime: json import attributes work for static and dynamic imports', timeout: 15000 }, async () => {
    await withTempDir('cts-json-attrs', async (root) => {
        await Deno.writeTextFile(join(root, 'data.json'), JSON.stringify({ a: 'b', c: { d: 10 } }));
        const entry = join(root, 'main.ts');
        await Deno.writeTextFile(entry, `
            import data1 from "./data.json" with { type: "json" };
            import data2 from "./data.json" with { type: "json" };
            const data3 = await import("./data.json", { with: { type: "json" } });
            console.log(JSON.stringify([data1, data2, data3.default]));
        `);

        const result = await runCno(['run', entry], root);
        strictEqual(result.code, 0, result.stderr);
        ok(result.stdout.includes('[{"a":"b","c":{"d":10}},{"a":"b","c":{"d":10}},{"a":"b","c":{"d":10}}]'), result.stdout);
    });
});

Deno.test({ name: 'cts runtime: unsupported attribute errors retain the complete name and value', timeout: 15000 }, async () => {
    await withTempDir('cts-unsupported-attrs', async (root) => {
        const entry = join(root, 'main.ts');
        await Deno.writeTextFile(entry, `
            for (const name of ["unsupported", "custom, name", ""]) {
                try {
                    await import("data:text/javascript,export default 1", { with: { [name]: "value" } });
                    throw new Error("unsupported attribute was accepted");
                } catch (error) {
                    if (error.code !== "ERR_IMPORT_ATTRIBUTE_UNSUPPORTED") throw error;
                    if (!error.message.includes(JSON.stringify(name))) throw error;
                    if (!error.message.includes('"value"')) throw error;
                }
            }
            console.log("unsupported-ok");
        `);
        const result = await runCno(['run', entry], root);
        strictEqual(result.code, 0, result.stderr);
        strictEqual(result.stdout.trim(), 'unsupported-ok');
    });
});
