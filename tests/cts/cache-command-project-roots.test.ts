import { strictEqual } from 'node:assert';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withPosixTempDir } from '../_helpers/temp.ts';

const decoder = new TextDecoder();

Deno.test('cache command: rejects local entries from different project config roots', async () =>
    withPosixTempDir('cache-cross-project-entries', async root => {
        const caller = join(root, 'caller');
        const firstProject = join(root, 'first-project');
        const secondProject = join(root, 'second-project');
        const cacheDir = join(root, 'cache');
        const execPath = Deno.execPath().replace(/ \(deleted\)$/, '');
        mkdirSync(caller, { recursive: true });
        mkdirSync(firstProject, { recursive: true });
        mkdirSync(secondProject, { recursive: true });
        for (const project of [firstProject, secondProject]) {
            writeFileSync(join(project, 'deno.json'), JSON.stringify({
                imports: { 'project-dependency': './dependency.ts' },
            }));
            writeFileSync(join(project, 'dependency.ts'), 'export const value = true;\n');
            writeFileSync(join(project, 'main.ts'), 'export { value } from "project-dependency";\n');
        }

        for (const secondConfigured of [true, false]) {
            if (!secondConfigured) rmSync(join(secondProject, 'deno.json'));
            for (const projects of [[firstProject, secondProject], [secondProject, firstProject]]) {
                const output = await new Deno.Command(execPath, {
                    args: [
                        'cache', '--silent', '--no-oxc', `--cache-dir=${cacheDir}`,
                        ...projects.map(project => join(project, 'main.ts')),
                    ],
                    cwd: caller,
                    env: {
                        ALL_PROXY: '', HTTPS_PROXY: '', HTTP_PROXY: '',
                        all_proxy: '', https_proxy: '', http_proxy: '',
                        NO_PROXY: '*', no_proxy: '*',
                    },
                    stdout: 'piped',
                    stderr: 'piped',
                }).output();
                const text = decoder.decode(output.stdout) + decoder.decode(output.stderr);
                const normalizedText = text.replaceAll('\\', '/');
                const normalizedFirstProject = firstProject.replaceAll('\\', '/');
                const normalizedSecondProject = secondProject.replaceAll('\\', '/');

                strictEqual(output.code, 1, text);
                strictEqual(normalizedText.includes('different project config roots'), true, text);
                strictEqual(normalizedText.includes(normalizedFirstProject), true, text);
                strictEqual(normalizedText.includes(normalizedSecondProject), true, text);
                strictEqual(normalizedText.includes('Run cno cache separately for each project.'), true, text);
                strictEqual(existsSync(join(firstProject, 'cts.lock')), false, 'must fail before writing the first project lock');
                strictEqual(existsSync(join(secondProject, 'cts.lock')), false, 'must fail before writing the second project lock');
                strictEqual(existsSync(cacheDir), false, 'must reject mixed contexts before installing polyfills');
            }
        }
    }));
