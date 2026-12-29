import { strictEqual } from 'node:assert';
import { runCno } from '../_helpers/cli-run';

const globalCases: [name: string, cases: [expression: string, expected: string, compareNode?: boolean][]][] = [
    ['global console: typed arrays report the element count, not byteLength', [
        ['new Float64Array([1.5])', 'Float64Array(1) [ 1.5 ]', true],
        ['new Float64Array([1.5, 2.5])', 'Float64Array(2) [ 1.5, 2.5 ]'],
        ['new Int32Array([7, 8])', 'Int32Array(2) [ 7, 8 ]', true],
        ['new Uint16Array([9])', 'Uint16Array(1) [ 9 ]'],
        ['new Float32Array([1, 2, 3])', 'Float32Array(3) [ 1, 2, 3 ]'],
        ['new BigInt64Array([1n])', 'BigInt64Array(1) [ 1n ]'],
        ['new Uint8Array([1, 2, 3])', 'Uint8Array(3) [ 1, 2, 3 ]'],
        ['new Int8Array([-1, -2])', 'Int8Array(2) [ -1, -2 ]'],
        ['new Float64Array([1, 2, 3, 4]).subarray(1, 3)', 'Float64Array(2) [ 2, 3 ]'],
        ['new Uint8Array(0)', 'Uint8Array(0) [  ]'],
    ]],
    ['global console: function kinds match node', [
        ['function named(){}', '[Function: named]', true],
        ['async function af(){}', '[AsyncFunction: af]', true],
        ['function* gf(){}', '[GeneratorFunction: gf]', true],
        ['async function* agf(){}', '[AsyncGeneratorFunction: agf]'],
        ['({m(){}}).m', '[Function: m]'],
        ['(function nn(){}).bind(null)', '[Function: bound nn]'],
        ['class Klass{}', '[class Klass]', true],
        ['class Sub extends Array{}', '[class Sub extends Array]'],
        ['Array', '[Function: Array]', true],
        ['Math.max', '[Function: max]'],
        ['() => {}', '[Function (anonymous)]', true],
        ['function(){}', '[Function (anonymous)]'],
        ['class{}', '[class (anonymous)]'],
        [
            `Object.defineProperty(function ev(){}, 'toString', {value: () => 'class Fake{}'})`,
            '[Function: ev]',
        ],
    ]],
    ['global console: null-prototype marker is preserved', [
        ['Object.create(null)', '[Object: null prototype] {}', true],
        ['Object.assign(Object.create(null), {a: 1})', '[Object: null prototype] { a: 1 }', true],
        ['({a: Object.create(null)})', '{ a: [Object: null prototype] {} }'],
        ['({a: 1})', '{ a: 1 }'],
    ]],
    ['global console: a bare object does not leak __proto__', [
        ['({})', '{}', true],
        ['({a: {}})', '{ a: {} }'],
    ]],
    ['global console: depth cutoff matches node console.log', [
        ['({a: {b: {c: {d: 1}}}})', '{ a: { b: { c: [Object] } } }', true],
        ['({a: {b: {c: {d: {e: 1}}}}})', '{ a: { b: { c: [Object] } } }'],
        ['({a: {b: {c: 1}}})', '{ a: { b: { c: 1 } } }'],
        ['({a: {b: {c: function foo(){}}}})', '{ a: { b: { c: [Function: foo] } } }'],
    ]],
    ['global console: Date renders as ISO, independent of host timezone', [
        ['new Date(0)', '1970-01-01T00:00:00.000Z', true],
        ['new Date(NaN)', 'Invalid Date'],
        ['({a: {b: {c: new Date(0)}}})', '{ a: { b: { c: 1970-01-01T00:00:00.000Z } } }'],
    ]],
    ['global console: Promise uses node spelling and shows rejection', [
        ['Promise.resolve(1)', 'Promise { 1 }', true],
        ['new Promise(() => {})', 'Promise { <pending> }'],
    ]],
    ['global console: Infinity carries no plus sign', [
        ['[NaN, Infinity, -Infinity]', '[ NaN, Infinity, -Infinity ]', true],
    ]],
    ['global console: string quoting picks the quote needing fewest escapes', [
        [`({a: "it's"})`, `{ a: "it's" }`, true],
        [`({a: 'plain'})`, `{ a: 'plain' }`],
    ]],
];

for (const [name, cases] of globalCases) {
    Deno.test(name, async () => {
        const source = cases.map(([expression]) => `console.log(${expression});`).join('\n');
        const result = await runCno(['eval', source], undefined, { NO_COLOR: '1' });
        strictEqual(result.code, 0, result.stderr);
        strictEqual(result.stdout.replace(/\r\n/g, '\n'), cases.map(([, expected]) => expected).join('\n') + '\n');
    });
}

Deno.test('global console: %O and console.dir honour node semantics', async () => {
    const result = await runCno(['eval', `
        console.log('%O', {a:{b:{c:{d:1}}}});
        console.dir({a:{b:{c:{d:1}}}}, {depth: 1});
        console.dir({a:{b:{c:{d:1}}}});
        console.dir({a:{b:{c:{d:1}}}}, {depth: 1, compact: true});
    `], undefined, { NO_COLOR: '1' });
    strictEqual(result.code, 0, result.stderr);
    strictEqual(result.stdout.replace(/\r\n/g, '\n'), [
        '{ a: { b: { c: [Object] } } }',
        '{\n  a: {\n    b: [Object]\n  }\n}',
        '{\n  a: {\n    b: {\n      c: {\n        d: 1\n      }\n    }\n  }\n}',
        '{ a: { b: [Object] } }',
        '',
    ].join('\n'));
});

Deno.test('global console: agrees with node:console on these shapes', async () => {
    const expressions = globalCases.flatMap(([, cases]) =>
        cases.filter(([, , compareNode]) => compareNode).map(([expression]) => expression));
    const source = `import nodeConsole from 'node:console';\n`
        + expressions.map(expression =>
            `{ const value = (${expression}); console.log(value); nodeConsole.log(value); }`).join('\n');
    const result = await runCno(['eval', source], undefined, { NO_COLOR: '1' });
    strictEqual(result.code, 0, result.stderr);
    const lines = result.stdout.replace(/\r\n/g, '\n').trimEnd().split('\n');
    strictEqual(lines.length, expressions.length * 2, result.stdout);
    for (let index = 0; index < expressions.length; index++) {
        strictEqual(lines[index * 2], lines[index * 2 + 1], expressions[index]);
    }
});
