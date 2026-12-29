import { deepStrictEqual, strictEqual, throws } from 'node:assert';
import { order, satisfies } from '../../cno/src/bun/semver/index.ts';

export function assertSemverOrder(): void {
    const versions = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0'];
    const cases: [string, string, number][] = [
        ['1.2.3', '1.2.4', -1],
        ['1.2.3-alpha.2', '1.2.3-alpha.11', -1],
        ['1.2.3-01', '1.2.3-1', 0],
        ['1.2.3-01.alpha', '1.2.3-1.beta', -1],
        ['1.2.3-1.00.alpha', '1.2.3-1.0.beta', -1],
        ['1.2.3-01', '1.2.3-1.alpha', -1],
        ['1.2.3-18446744073709551615', '1.2.3-18446744073709551616', -1],
        ['1.2.3-18446744073709551616', '1.2.3-100000000000000000000', 1],
        ['1.2.3-18446744073709551616', '1.2.3-0a', 1],
        ['1.2.3-018446744073709551616', '1.2.3-18446744073709551616', -1],
        ['18446744073709551615.0.0', '1.0.0', 1],
        ['1.2.18446744073709551615', '1.2', 0],
        ['1.2.3-1', '1.2.3-alpha', -1],
        ['1.2.3-alpha', '1.2.3', -1],
        ['1.2.3-alpha..2', '1.2.3-alpha..10', -1],
        ['v01.002.003+one', '1.2.3+two', 0],
        ['= v 1.2.3-rc.1+linux+x64', '1.2.3rc.1', 0],
        ['1.2.3alpha-beta+build', '1.2.3-beta', 0],
        ['1.2.', '1.2.x', 0],
        ['1.2.3-β', 'invalid', 0],
        ['1.2', '1.2.99', 1],
        ['*', '1.2.3', 1],
        ['*', '999.999.999', 1],
        ...versions.slice(1).map((version, index): [string, string, number] => [versions[index], version, -1]),
    ];
    for (const [left, right, expected] of cases) {
        strictEqual(order(left, right), expected, `${left} vs ${right}`);
        strictEqual(order(right, left), -expected || 0, `${right} vs ${left}`);
    }
    for (const version of ['invalid', 'not a version', '1.2.3x', '1.2.3.4', '1.2.3\t']) {
        throws(() => order(version, '1.0.0'), new RegExp(`Invalid SemVer: ${version}\n`));
    }
    throws(() => order(Symbol('version'), '1.0.0'), TypeError);
    strictEqual(order({ toString: () => '1.0.0' }, '1.0.0'), 0);
    for (const component of ['18446744073709551616', '9999999999999999999999999']) {
        for (const version of [`${component}.0.0`, `0.${component}.0`, `0.0.${component}`, `1.x.${component}`]) {
            throws(() => order(version, '1.0.0'), { message: `Invalid SemVer: ${version}\n` });
        }
    }
}

export function assertSemverCoercion(): void {
    const trace: string[] = [];
    const version = new Proxy({}, {
        get(_target, key) {
            trace.push(`version:get:${String(key)}`);
            if (key === Symbol.toPrimitive) return (hint: string) => {
                trace.push(`version:primitive:${hint}`);
                return 'invalid';
            };
        },
    });
    const sentinel = { sentinel: true };
    const range = new Proxy({}, {
        get(_target, key) {
            trace.push(`range:get:${String(key)}`);
            if (key === Symbol.toPrimitive) return () => { throw sentinel; };
        },
    });
    throws(() => satisfies(version, range), error => error === sentinel);
    deepStrictEqual(trace, [
        'version:get:Symbol(Symbol.toPrimitive)',
        'version:primitive:string',
        'range:get:Symbol(Symbol.toPrimitive)',
    ]);
}

export function assertSemverRanges(): void {
    const cases: [string, unknown, boolean][] = [
        ['1.2.3', '^1.2.0', true], ['2.0.0', '^1.2.0', false],
        ['0.2.9', '^0.2.3', true], ['0.3.0', '^0.2.3', false],
        ['0.0.4', '^0.0.3', false], ['0.0.9', '^0.0', true],
        ['0.0.0-a', '>=0.0.0 <=0.0.0-rc', true], ['0.0.0-a', '>=0.0.0', false],
        ['0.1.0', '^0.0.0,<1.0.0', false],
        ['0.1.0-a', '>=0.1.0 <=0.1.0-rc', false],
        ['1.2.9', '~1.2', true], ['1.3.0', '~1.2', false],
        ['1.2.9', '1.2.x', true], ['1.3.0', '1.2.*', false],
        ['1.3.0', '>1.2', true], ['1.2.9', '>1.2', false],
        ['1.2.9', '<=1.2', true], ['1.3.0', '<=1.2', false],
        ['1.4.9', '1.2 - 1.4', true], ['1.5.0', '1.2 - 1.4', false],
        ['1.2.9', '1.2 - 1.3', true], ['1.4.0', '1.2 - 1.3', false],
        ['2.0.0', '>=1 <2 || >=2.0.0', true],
        ['1.5.0', '>=1,<2', true], ['2.0.0', '>=1,<2', false],
        ['1.2.3', '1.2.3, 2.x', true], ['2.5.0', '1.2.3, 2.x', true],
        ['3.0.0', '1.2.3, 2.x', false], ['1.2.3', '1 | 2', true],
        ['3.0.0', '1 | 2', false], ['1.5.0', '1-2', true],
        ['2.0.0', '1.2.3 -2.0.0', true], ['2.0.1', '1.2.3 -2.0.0', false],
        ['1.3.0', '1.2 -\tv 2', true], ['1.2.3', '1.2.3 - =v2', false],
        ['1.0.0', '1.2.3 - vvvvvv || 3', false],
        ['1.2.3', '1.2.3 - 2.0.0 3.0.0 - 4.0.0', true],
        ['2.5.0', '1.2.3 - 2.0.0 3.0.0 - 4.0.0', false],
        ['1.2.3', '1.2.3.4', true], ['4.5.6', '1.2.3.4', true],
        ['3.4.5', '1.2.3.4', false], ['1.2.3', '1.2.3.4.5', true],
        ['= v 1.2.3+build+platform', '1.2.3', true], ['1.2.3', '1.2.3+build+platform', true],
        ['1.2.3-rc.1+build+platform', '1.2.3-rc.1', true],
        ['1.2.3-beta', '1.2.3alpha-beta', true],
        ['1.2.3\t', '1.2.3', true], ['1.2.3x', '>=1.2.3-0', false],
        ['1.2.3', '* || β', false], ['1.2.3\u00a0', '*', false],
        ['1.2.3-alpha', '*', false], ['1.2.3-alpha.2', '>=1.2.3-alpha <2', true],
        ['1.3.0-alpha', '>=1.2.3-alpha <2', false],
        ['1.2.3-a', '^1.2.3-a', true], ['1.3.0-a', '^1.2.3-a', false],
        ['1.2.3-alpha.1', '>1.2.3-alpha <1.2.3', true],
        ['1.2.4-alpha', '>1.2.3-alpha <2', false],
        ['1.2.3-alpha..2', '>1.2.3-alpha..1 <1.2.3', true],
        ['2.0.0', '1.2.3 || *', true], ['2.0.0', '* || 1.2.3', true],
        ['2.0.0', '1.2.3 ||', false], ['2.0.0', '|| 1.2.3', false],
        ['1.2.3-a', '1.2.3 || *', false], ['1.2.3-a', '1.2.3-a || *', true],
        ['1.2.3-01', '1.2.3-1', false], ['1.2.3-01', '>=1.2.3-1', true],
        ['1.2.3-01', '1.2.3-1 || *', true],
        ['1.2.3-01', '1.2.3-1 ||', false], ['1.2.3-01', 'foo || 1.2.3-1', false],
        ['1.2.3-01', '= 1.2.3-1', false], ['1.2.3-01', '1.2.3-1 | 2.0.0', true],
        ['1.2.3-01', '^foo 1.2.3-1', false], ['1.2.3-01', '1.2.3-1 ^foo', true],
        ['1.2.3-01.alpha', '>=1.2.3-1.alpha <1.2.3-1.beta', true],
        ['1.2.3-01.alpha', '>=1.2.3-1.beta <1.2.3', false],
        ['1.2.3-1.00.alpha', '>=1.2.3-1.0.beta', false],
        ['1.2.3-01', '>1.2.3-1 <1.2.3-1.beta', false],
        ['1.2.3-01.alpha', '1.2.3-1.alpha', false],
        ['1.2.3-01.alpha', '1.2.3-1.alpha || *', true],
        ['18446744073709551615.0.0', '^18446744073709551615.0.0', true],
        ['2.0.0-a', '>1.18446744073709551615 >=2.0.0-a', false],
        ['2.0.0', '>1.18446744073709551615 >=2.0.0-a', true],
        ['18446744073709551616.0.0', '*', false],
        ['1.2.3', '<18446744073709551616.0.0', false],
        ['1.2.3', '18446744073709551616.0.0 || *', false],
        ['1.2.3', '* || 1 || 18446744073709551616.0.0', false],
        ['1.2.3', 'v='.repeat(8192) + '^2', false],
        ['1.2.3', 'v='.repeat(8192) + '1.x', true],
        ['01.2.3+build', '1.2.3', true], ['invalid', '*', false],
        ['1.0.0', 'not a range', true], ['1.0.0-alpha', 'not a range', false],
        ['1.2.3', 'not a range', true], ['1.2.3-a', 'not a range', false],
        ['1.0.0', null, true], ['1.0.0', '', true],
        ['1.2.3', null, true], ['2.0.0', '', true],
    ];
    for (const [version, range, expected] of cases) {
        strictEqual(satisfies(version, range), expected, `${version} satisfies ${range}`);
    }
    throws(() => satisfies('1.2.3', Symbol('range')), TypeError);
}
