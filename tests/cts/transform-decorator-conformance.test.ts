import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { Transformer } from '../../cts/src/source/transform.ts';
import { tryLoadOxc } from '../../cts/src/oxc.ts';

const oxc = tryLoadOxc();

function runCommonJs(source: string): Record<string, unknown> {
    ok(oxc, 'native OXC is required for decorator conformance tests');
    const transformer = new Transformer({ sourceMaps: false });
    transformer.setOxc(oxc);
    const code = transformer.transformForCjs(source, 'decorator-conformance.js');
    const module = { exports: {} as Record<string, unknown> };
    new Function('module', 'exports', code)(module, module.exports);
    return module.exports;
}

function indexOfEvent(events: string[], event: string): number {
    const index = events.indexOf(event);
    ok(index >= 0, `missing event ${event}: ${events.join(', ')}`);
    return index;
}

Deno.test('cts decorators: evaluate once and apply same-element decorators in reverse', () => {
    const result = runCommonJs(`
        const events = [];
        let keyCount = 0;
        function computedKey() {
            keyCount++;
            events.push('key');
            return 'field';
        }
        function decorator(label) {
            events.push('eval:' + label);
            return function(value, context) {
                events.push('apply:' + label + ':' + context.kind + ':' + String(context.name));
                context.addInitializer(function() {
                    events.push('init:' + label + ':' + String(context.name));
                });
                if (context.kind === 'field') {
                    return function(initial) {
                        events.push('field-init:' + label);
                        return initial + 1;
                    };
                }
                return value;
            };
        }
        @decorator('class')
        class Subject {
            @decorator('field') [computedKey()] = 1;
            @decorator('outer')
            @decorator('inner')
            method() { return this.field; }
        }
        const instance = new Subject();
        module.exports = { events, keyCount, instance, Subject };
    `);
    const events = result.events as string[];
    const instance = result.instance as { field: number; method(): number };

    strictEqual(result.keyCount, 1, 'computed key must be evaluated once');
    strictEqual(events.filter(event => event === 'eval:field').length, 1);
    strictEqual(events.filter(event => event === 'apply:field:field:field').length, 1);
    strictEqual(events.filter(event => event === 'field-init:field').length, 1);
    strictEqual(instance.field, 2);
    strictEqual(instance.method(), 2);

    const outerEvaluation = indexOfEvent(events, 'eval:outer');
    const innerEvaluation = indexOfEvent(events, 'eval:inner');
    const innerApplication = indexOfEvent(events, 'apply:inner:method:method');
    const outerApplication = indexOfEvent(events, 'apply:outer:method:method');
    strictEqual(outerEvaluation < innerEvaluation, true);
    strictEqual(innerApplication < outerApplication, true);
    strictEqual(events.filter(event => event === 'key').length, 1);

    deepStrictEqual(
        events.filter(event => event.startsWith('apply:')).map(event => event.split(':')[1]),
        ['inner', 'outer', 'field', 'class'],
    );
});

Deno.test('cts decorators: class replacement preserves declaration, expression, and export identity', () => {
    const result = runCommonJs(`
        function replace(value) {
            return class Replacement extends value {
                static replaced = true;
            };
        }
        @replace
        class Declaration {
            method() { return 'declaration'; }
        }
        const Expression = @replace class NamedExpression {
            method() { return 'expression'; }
        };
        module.exports = {
            named: Declaration,
            default: Declaration,
            expression: Expression,
            declarationValue: new Declaration().method(),
            expressionValue: new Expression().method(),
        };
    `);
    const named = result.named as { replaced: boolean };
    const defaultExport = result.default;
    const expression = result.expression as { replaced: boolean };

    strictEqual(named, defaultExport, 'named and default exports must share replacement class');
    strictEqual(named.replaced, true);
    strictEqual(expression.replaced, true);
    strictEqual(result.declarationValue, 'declaration');
    strictEqual(result.expressionValue, 'expression');
});

Deno.test('cts decorators: thrown application preserves identity and short-circuits later decorators', () => {
    const result = runCommonJs(`
        const events = [];
        const failure = new Error('decorator failure');
        function mark(label) {
            events.push('eval:' + label);
            return function(value) {
                events.push('apply:' + label);
                return value;
            };
        }
        function throwingDecorator() {
            events.push('eval:throw');
            return function() {
                events.push('apply:throw');
                throw failure;
            };
        }
        try {
            @mark('outer')
            @throwingDecorator()
            @mark('inner')
            class Broken {}
        } catch (error) {
            module.exports = { error, failure, events };
        }
    `);
    const events = result.events as string[];

    strictEqual(result.error, result.failure, 'decorator error identity must be preserved');
    strictEqual(events.includes('apply:inner'), true);
    strictEqual(events.includes('apply:throw'), true);
    strictEqual(events.includes('apply:outer'), false, 'outer decorator must not run after failure');
    strictEqual(events.includes('init:inner'), false, 'failed class must not run initializers');
    strictEqual(indexOfEvent(events, 'eval:outer') < indexOfEvent(events, 'eval:throw'), true);
    strictEqual(indexOfEvent(events, 'eval:throw') < indexOfEvent(events, 'eval:inner'), true);
    strictEqual(indexOfEvent(events, 'apply:inner') < indexOfEvent(events, 'apply:throw'), true);
});
