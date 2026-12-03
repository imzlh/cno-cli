import { strictEqual } from 'node:assert';
import { join } from 'node:path';
import { runCno } from '../_helpers/cli-run';
import { withTempDir } from '../_helpers/temp.ts';

// Run global console formatting in a subprocess to exercise the native facade
// separately from node:console's util.inspect path. Expectations were measured
// on Node v24.18.0; the final test also compares both public entry points.

interface RunResult { code: number; stdout: string; stderr: string }

async function runScript(dir: string, source: string): Promise<RunResult> {
    const file = join(dir, `probe-${Math.random().toString(36).slice(2)}.js`);
    Deno.writeTextFileSync(file, source);
    const output = await runCno(['run', file], undefined, { NO_COLOR: '1' });
    return {
        code: output.code,
        stdout: output.stdout.replace(/\r\n/g, '\n').trimEnd(),
        stderr: output.stderr.replace(/\r\n/g, '\n').trimEnd(),
    };
}

/** Renders `expr` through the GLOBAL console and returns the single output line. */
async function renderGlobal(dir: string, expr: string): Promise<string> {
    const res = await runScript(dir, `console.log(${expr});\n`);
    strictEqual(res.code, 0, `probe exited ${res.code}: ${res.stderr}`);
    return res.stdout;
}

const globalCases: [name: string, prefix: string, cases: [expression: string, expected: string][]][] = [
    ['global console: typed arrays report the element count, not byteLength', 'gconsole-ta', [
        ['new Float64Array([1.5])', 'Float64Array(1) [ 1.5 ]'],
        ['new Float64Array([1.5, 2.5])', 'Float64Array(2) [ 1.5, 2.5 ]'],
        ['new Int32Array([7, 8])', 'Int32Array(2) [ 7, 8 ]'],
        ['new Uint16Array([9])', 'Uint16Array(1) [ 9 ]'],
        ['new Float32Array([1, 2, 3])', 'Float32Array(3) [ 1, 2, 3 ]'],
        ['new BigInt64Array([1n])', 'BigInt64Array(1) [ 1n ]'],
        ['new Uint8Array([1, 2, 3])', 'Uint8Array(3) [ 1, 2, 3 ]'],
        ['new Int8Array([-1, -2])', 'Int8Array(2) [ -1, -2 ]'],
        ['new Float64Array([1, 2, 3, 4]).subarray(1, 3)', 'Float64Array(2) [ 2, 3 ]'],
        ['new Uint8Array(0)', 'Uint8Array(0) [  ]'],
    ]],
    ['global console: function kinds match node', 'gconsole-fn', [
        ['function named(){}', '[Function: named]'],
        ['async function af(){}', '[AsyncFunction: af]'],
        ['function* gf(){}', '[GeneratorFunction: gf]'],
        ['async function* agf(){}', '[AsyncGeneratorFunction: agf]'],
        ['({m(){}}).m', '[Function: m]'],
        ['(function nn(){}).bind(null)', '[Function: bound nn]'],
        ['class Klass{}', '[class Klass]'],
        ['class Sub extends Array{}', '[class Sub extends Array]'],
        ['Array', '[Function: Array]'],
        ['Math.max', '[Function: max]'],
        ['() => {}', '[Function (anonymous)]'],
        ['function(){}', '[Function (anonymous)]'],
        ['class{}', '[class (anonymous)]'],
        [
            `Object.defineProperty(function ev(){}, 'toString', {value: () => 'class Fake{}'})`,
            '[Function: ev]',
        ],
    ]],
    ['global console: null-prototype marker is preserved', 'gconsole-np', [
        ['Object.create(null)', '[Object: null prototype] {}'],
        ['Object.assign(Object.create(null), {a: 1})', '[Object: null prototype] { a: 1 }'],
        ['({a: Object.create(null)})', '{ a: [Object: null prototype] {} }'],
        ['({a: 1})', '{ a: 1 }'],
    ]],
    ['global console: a bare object does not leak __proto__', 'gconsole-proto', [
        ['({})', '{}'],
        ['({a: {}})', '{ a: {} }'],
    ]],
    ['global console: depth cutoff matches node console.log', 'gconsole-depth', [
        ['({a: {b: {c: {d: 1}}}})', '{ a: { b: { c: [Object] } } }'],
        ['({a: {b: {c: {d: {e: 1}}}}})', '{ a: { b: { c: [Object] } } }'],
        ['({a: {b: {c: 1}}})', '{ a: { b: { c: 1 } } }'],
        ['({a: {b: {c: function foo(){}}}})', '{ a: { b: { c: [Function: foo] } } }'],
    ]],
    ['global console: Date renders as ISO, independent of host timezone', 'gconsole-date', [
        ['new Date(0)', '1970-01-01T00:00:00.000Z'],
        ['new Date(NaN)', 'Invalid Date'],
        ['({a: {b: {c: new Date(0)}}})', '{ a: { b: { c: 1970-01-01T00:00:00.000Z } } }'],
    ]],
    ['global console: Promise uses node spelling and shows rejection', 'gconsole-promise', [
        ['Promise.resolve(1)', 'Promise { 1 }'],
        ['new Promise(() => {})', 'Promise { <pending> }'],
    ]],
    ['global console: Infinity carries no plus sign', 'gconsole-inf', [
        ['[NaN, Infinity, -Infinity]', '[ NaN, Infinity, -Infinity ]'],
    ]],
    ['global console: string quoting picks the quote needing fewest escapes', 'gconsole-quote', [
        [`({a: "it's"})`, `{ a: "it's" }`],
        [`({a: 'plain'})`, `{ a: 'plain' }`],
    ]],
];

for (const [name, prefix, cases] of globalCases) {
    Deno.test(name, async () => {
        await withTempDir(prefix, async (dir) => {
            for (const [expression, expected] of cases) {
                strictEqual(await renderGlobal(dir, expression), expected);
            }
        });
    });
}

Deno.test('global console: %O and console.dir honour node semantics', async () => {
    await withTempDir('gconsole-dir', async (dir) => {
        // node's %O is inspect(arg) with DEFAULT options, i.e. depth 2.
        const o = await runScript(dir,
            `console.log('%O', {a:{b:{c:{d:1}}}});\n`);
        strictEqual(o.code, 0, o.stderr);
        strictEqual(o.stdout, '{ a: { b: { c: [Object] } } }');

        // console.dir previously discarded a caller-supplied depth outright, so
        // `{depth: 1}` behaved exactly like no options at all. Only `depth` was
        // made conditional; `dir`'s expanded (compact: false) default is
        // retained deliberately, so compare against the multi-line form.
        const d1 = await runScript(dir, `console.dir({a:{b:{c:{d:1}}}}, {depth: 1});\n`);
        strictEqual(d1.code, 0, d1.stderr);
        strictEqual(d1.stdout, '{\n  a: {\n    b: [Object]\n  }\n}');

        // The negative control: without an explicit depth, `dir` still expands
        // deeply, so the assertion above is testing the option and not just the
        // default.
        const d2 = await runScript(dir, `console.dir({a:{b:{c:{d:1}}}});\n`);
        strictEqual(d2.code, 0, d2.stderr);
        strictEqual(d2.stdout, '{\n  a: {\n    b: {\n      c: {\n        d: 1\n      }\n    }\n  }\n}');

        // An explicit `compact` is honoured too.
        const d3 = await runScript(dir,
            `console.dir({a:{b:{c:{d:1}}}}, {depth: 1, compact: true});\n`);
        strictEqual(d3.code, 0, d3.stderr);
        strictEqual(d3.stdout, '{ a: { b: [Object] } }');
    });
});

Deno.test('global console: agrees with node:console on these shapes', async () => {
    await withTempDir('gconsole-parity', async (dir) => {
        // The point of the whole exercise: the two implementations must not
        // disagree, so formatting work verified against one reaches the other.
        const exprs = [
            'new Float64Array([1.5])',
            'new Int32Array([7, 8])',
            'function named(){}',
            'async function af(){}',
            'function* gf(){}',
            'class Klass{}',
            'Object.create(null)',
            'Object.assign(Object.create(null), {a: 1})',
            '({})',
            '({a: {b: {c: {d: 1}}}})',
            'new Date(0)',
            'Promise.resolve(1)',
            '[NaN, Infinity, -Infinity]',
            `({a: "it's"})`,
            'Array',
            '() => {}',
        ];
        const src = `import nodeConsole from 'node:console';\n`
            + exprs.map((e) =>
                `{ const v = (${e}); console.log(v); nodeConsole.log(v); }`).join('\n')
            + '\n';
        const res = await runScript(dir, src);
        strictEqual(res.code, 0, `parity probe exited ${res.code}: ${res.stderr}`);
        const lines = res.stdout.split('\n');
        strictEqual(lines.length, exprs.length * 2,
            `expected ${exprs.length * 2} lines, got ${lines.length}:\n${res.stdout}`);
        for (let i = 0; i < exprs.length; i++) {
            strictEqual(lines[i * 2], lines[i * 2 + 1],
                `global console and node:console disagree on \`${exprs[i]}\``);
        }
    });
});
