import { deepStrictEqual, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { writeCachedNpmPackage } from '../_helpers/npm-fixture.ts';
import { withTempDir } from '../_helpers/temp.ts';
import { runCno } from '../_helpers/cli-stage-run.ts';

Deno.test({ name: 'cli stage upstream npm: workers can import npm while another worker closes', timeout: 20000 }, async () => {
    await withTempDir('cli-npm-worker-shutdown-import', async (root) => {
        const cacheDir = join(root, 'cache');
        await writeCachedNpmPackage(cacheDir, '@denotest/add', '1.0.0', {
            type: 'module',
        }, {
            'index.js': `
                self.postMessage('npm-import-started');
                await new Promise((resolve) => {
                    const release = (event) => {
                        if (event.data !== 'release-npm-import') return;
                        self.removeEventListener('message', release);
                        resolve();
                    };
                    self.addEventListener('message', release);
                });
                export function add(a, b) { return a + b; }
            `,
        });
        await writeCachedNpmPackage(cacheDir, '@denotest/subtract', '1.0.0', {
            type: 'module',
        }, {
            'index.js': 'export function subtract(a, b) { return a - b; }\n',
        });
        await Deno.writeTextFile(join(root, 'worker1.ts'), `
            self.postMessage('loading');
            const [{ add }, { subtract }] = await Promise.all([
                import("npm:@denotest/add@1.0.0"),
                import("npm:@denotest/subtract@1.0.0"),
            ]);
            self.postMessage("loaded:" + add(1, 2) + ":" + subtract(5, 3));
            self.close();
        `);
        await Deno.writeTextFile(join(root, 'worker2.ts'), `
            self.postMessage("ready");
            self.onmessage = (event) => {
                if (event.data !== "close") return;
                self.postMessage("closing");
                self.close();
                console.log("WILL NOT BE PRINTED");
            };
        `);
        await Deno.writeTextFile(join(root, 'main.ts'), `
            const messages = [];
            const worker1 = new Worker(new URL("./worker1.ts", import.meta.url), { type: "module" });
            const worker2 = new Worker(new URL("./worker2.ts", import.meta.url), { type: "module" });
            let worker1Loaded = false;
            let worker2Closing = false;
            let worker1ImportStarted = false;
            let worker2Ready = false;
            let closeSent = false;
            let timer;
            try {
                await new Promise((resolve, reject) => {
                    const finish = () => {
                        if (worker1Loaded && worker2Closing) resolve();
                    };
                    const fail = (event) => reject(event.error ?? new Error(event.message ?? "worker failed"));
                    const closeWorker2DuringImport = () => {
                        if (closeSent || !worker1ImportStarted || !worker2Ready) return;
                        closeSent = true;
                        worker2.postMessage("close");
                    };
                    worker1.onmessage = (event) => {
                        if (event.data === "loading") return;
                        if (event.data === "npm-import-started") {
                            worker1ImportStarted = true;
                            messages.push(event.data);
                            closeWorker2DuringImport();
                        } else if (event.data === "loaded:3:2") {
                            messages.push(event.data);
                            worker1Loaded = true;
                            finish();
                        }
                    };
                    worker2.onmessage = (event) => {
                        if (event.data === "ready") {
                            worker2Ready = true;
                            closeWorker2DuringImport();
                            return;
                        }
                        messages.push(event.data);
                        if (event.data === "closing") {
                            worker2Closing = true;
                            worker1.postMessage("release-npm-import");
                            finish();
                        }
                    };
                    worker1.onerror = fail;
                    worker2.onerror = fail;
                    timer = setTimeout(
                        () => reject(new Error("worker handshake timed out: " + JSON.stringify(messages))),
                        8000,
                    );
                });
                console.log(messages.sort().join("|"));
            } finally {
                clearTimeout(timer);
                await Promise.allSettled([worker1.terminate(), worker2.terminate()]);
            }
        `);

        const result = await runCno(['run', `--cache-dir=${cacheDir}`, 'main.ts'], root);
        strictEqual(result.code, 0, result.stderr);
        strictEqual(result.stdout.trim(), 'closing|loaded:3:2|npm-import-started');
    });
});

Deno.test({ name: 'cli stage upstream npm: package json import attributes read npm package metadata', timeout: 20000 }, async () => {
    await withTempDir('cli-npm-json-import-attribute', async (root) => {
        const cacheDir = join(root, 'cache');
        const optionalDependencies: Record<string, string> = {};
        for (const platform of ['linux', 'mac', 'windows']) {
            const name = '@denotest/binary-package-' + platform;
            optionalDependencies[name] = '1.0.0';
            await writeCachedNpmPackage(cacheDir, name, '1.0.0', {}, {});
        }
        await writeCachedNpmPackage(cacheDir, '@denotest/binary-package', '1.0.0', { optionalDependencies }, {});
        await Deno.writeTextFile(join(root, 'main.js'), `
            import json from "npm:@denotest/binary-package@1.0.0/package.json" with { type: "json" };
            console.log(json.name);
            console.log(json.optionalDependencies["@denotest/binary-package-linux"]);
        `);

        const result = await runCno(['run', '--cached-only', `--cache-dir=${cacheDir}`, 'main.js'], root);
        strictEqual(result.code, 0, result.stderr);
        deepStrictEqual(result.stdout.trim().split(/\r?\n/), ['@denotest/binary-package', '1.0.0']);
    });
});

Deno.test({ name: 'cli stage upstream npm: local node_modules imports share package module identity', timeout: 20000 }, async () => {
    await withTempDir('cli-npm-node-modules-identity', async (root) => {
        const pkgDir = join(root, 'node_modules', '@denotest', 'esm-basic');
        await Deno.mkdir(pkgDir, { recursive: true });
        await Deno.writeTextFile(join(pkgDir, 'package.json'), JSON.stringify({
            name: '@denotest/esm-basic',
            version: '1.0.0',
            type: 'module',
            main: './main.mjs',
        }));
        await Deno.writeTextFile(join(pkgDir, 'main.mjs'), `
            let value = 0;
            export function setValue(newValue) { value = newValue; }
            export function getValue() { return value; }
        `);
        await Deno.writeTextFile(join(root, 'main.ts'), `
            import * as myImport1 from "@denotest/esm-basic";
            import * as myImport2 from "./node_modules/@denotest/esm-basic/main.mjs";
            import * as myImport3 from "@denotest/esm-basic/main.mjs";
            myImport1.setValue(5);
            myImport2.setValue(2);
            console.log(myImport1.getValue());
            console.log(myImport2.getValue());
            console.log(myImport3.getValue());
        `);

        const result = await runCno(['run', 'main.ts'], root);
        strictEqual(result.code, 0, result.stderr);
        deepStrictEqual(result.stdout.trim().split(/\r?\n/), ['2', '2', '2']);
    });
});

Deno.test({ name: 'cli stage upstream npm: npm specifier can match local node_modules semver range', timeout: 20000 }, async () => {
    await withTempDir('cli-npm-by-nm-range', async (root) => {
        const pkgDir = join(root, 'node_modules', 'package');
        await Deno.mkdir(pkgDir, { recursive: true });
        await Deno.writeTextFile(join(pkgDir, 'package.json'), JSON.stringify({
            name: 'package',
            version: '1.0.0',
            main: './index.js',
        }));
        await Deno.writeTextFile(join(pkgDir, 'index.js'), 'exports.add = (a, b) => a + b;\n');
        await Deno.writeTextFile(join(root, 'main.ts'), `
            import { add } from "npm:package@1";
            console.log(add(2, 3));
        `);

        const result = await runCno(['run', 'main.ts'], root);
        strictEqual(result.code, 0, result.stderr);
        strictEqual(result.stdout.trim(), '5');
    });
});
