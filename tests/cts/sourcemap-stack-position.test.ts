import { ok, strictEqual } from 'node:assert';

// Erased syntax keeps transformed and original source positions distinct.
interface Erased1 { a: number }
type ErasedAlias1 = Erased1[];
interface Erased2 { b: string }
type ErasedAlias2 = Readonly<Erased2>;
declare const ERASED_DECL: number;
interface Erased3 { c: boolean }
type ErasedAlias3 = Partial<Erased3>;
interface Erased4 { d: number }
type ErasedAlias4 = Erased4 | Erased1;
interface Erased5 { e: number }

// Keep asserted source positions in sync when editing the fixture.
function thrower(): never {
    throw new Error('smap-probe');
}

const CALL_LINE = 21;
function caller(): void { thrower(); }
const CALLER_CALL_COL = 27;

function frameOf(stack: string, fn: string): { line: number; col: number } | null {
    for (const raw of stack.split('\n')) {
        if (!raw.includes(fn)) continue;
        const m = raw.match(/sourcemap-stack-position\.test\.ts:(\d+):(\d+)/);
        if (m) return { line: Number(m[1]), col: Number(m[2]) };
    }
    return null;
}

Deno.test('sourcemap: .ts stack frames report the ORIGINAL line', () => {
    let stack = '';
    try {
        caller();
    } catch (e) {
        stack = (e as Error).stack ?? '';
    }
    ok(stack, 'error must carry a stack');

    const top = frameOf(stack, 'at thrower');
    ok(top, `no thrower frame in:\n${stack}`);
    strictEqual(top!.line, 17, 'thrower frame must map to the original throw line');

    const mid = frameOf(stack, 'at caller');
    ok(mid, `no caller frame in:\n${stack}`);
    strictEqual(mid!.line, CALL_LINE, 'caller frame must map to the original call line');
});

// Deno-compatible CallSite getters use original positions even with a custom formatter.
Deno.test('sourcemap: CallSite positions must be mapped like error.stack', () => {
    const saved = Error.prepareStackTrace;
    let sites: unknown[] | null = null;
    Error.prepareStackTrace = (_err, cs) => {
        sites = cs as unknown[];
        return 'SENTINEL';
    };
    try {
        try { caller(); } catch (e) { void (e as Error).stack; }
    } finally {
        Error.prepareStackTrace = saved;
    }

    ok(sites, 'Error.prepareStackTrace must be invoked for .ts errors');

    type CallSite = {
        getFileName(): string | null;
        getFunctionName(): string | null;
        getLineNumber(): number | null;
        getColumnNumber(): number | null;
    };
    const list = sites as unknown as CallSite[];
    const inFile = list.filter(cs => {
        const f = cs.getFileName();
        return typeof f === 'string' && f.includes('sourcemap-stack-position.test.ts');
    });
    ok(inFile.length >= 2, `expected >=2 in-file CallSites, got ${inFile.length}`);

    // Select named frames so unrelated line matches cannot satisfy these assertions.
    const csCaller = inFile.find(cs => cs.getFunctionName() === 'caller');
    ok(csCaller, `no 'caller' CallSite among [${inFile.map(c => c.getFunctionName()).join(', ')}]`);
    const csThrower = inFile.find(cs => cs.getFunctionName() === 'thrower');
    ok(csThrower, `no 'thrower' CallSite among [${inFile.map(c => c.getFunctionName()).join(', ')}]`);

    let strStack = '';
    try { caller(); } catch (e) { strStack = (e as Error).stack ?? ''; }
    const strCaller = frameOf(strStack, 'at caller');
    ok(strCaller, `no caller frame in string stack:\n${strStack}`);

    const why = ' -- the CallSite branch of build_backtrace() ' +
        '(circu.js/deps/quickjs/quickjs.c) must call rt->backtrace_hook like the ' +
        'string branch does; without it prepareStackTrace sees generated ' +
        'post-transform positions while error.stack sees mapped original ones.';

    strictEqual(csCaller!.getLineNumber(), CALL_LINE,
        `CallSite 'caller' line must be the mapped original ${CALL_LINE}` + why);
    strictEqual(csThrower!.getLineNumber(), 17,
        'CallSite \'thrower\' line must be the mapped original 17' + why);
    strictEqual(csCaller!.getColumnNumber(), CALLER_CALL_COL,
        `CallSite 'caller' column must be the mapped original ${CALLER_CALL_COL}` + why);

    strictEqual(
        `${csCaller!.getLineNumber()}:${csCaller!.getColumnNumber()}`,
        `${strCaller!.line}:${strCaller!.col}`,
        'CallSite and error.stack must report the SAME position for the same frame' + why,
    );
});

Deno.test('sourcemap: prepareStackTrace return value must not be rewritten', () => {
    const saved = Error.prepareStackTrace;
    Error.prepareStackTrace = () => 'SENTINEL';
    let stringStack = '';
    try {
        try { caller(); } catch (e) { stringStack = String((e as Error).stack); }
    } finally {
        Error.prepareStackTrace = saved;
    }

    strictEqual(
        stringStack,
        'SENTINEL',
        'error.stack must be exactly what prepareStackTrace returned; a ' +
        'prepended "Name: message" header means installLazyErrorStack() in ' +
        'cno/src/webapi/basic.ts is re-synthesizing the stack over the hook',
    );
});

Deno.test('sourcemap: CallSite array must not contain Error-proxy frames', () => {
    const saved = Error.prepareStackTrace;
    let sites: unknown[] | null = null;
    Error.prepareStackTrace = (_e, cs) => { sites = cs as unknown[]; return ''; };
    try {
        try { caller(); } catch {}
    } finally {
        Error.prepareStackTrace = saved;
    }
    ok(sites, 'hook must run');

    type CallSite = {
        getFileName(): string | null;
        getFunctionName(): string | null;
        getLineNumber(): number | null;
    };
    const list = sites as unknown as CallSite[];
    // Native proxy-construction frames must not reach user CallSite arrays.
    const bogus = list.filter(cs =>
        cs.getFunctionName() === 'construct'
        && (cs.getFileName() === null || cs.getFileName() === '<core>'));
    strictEqual(
        bogus.length,
        0,
        'Error proxy frames must not leak into the CallSite array: ' +
        bogus.map(c => `${c.getFunctionName()}@${c.getFileName()}:${c.getLineNumber()}`).join(', '),
    );
});
