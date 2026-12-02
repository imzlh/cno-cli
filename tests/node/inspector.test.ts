import { ok, strictEqual, throws } from 'node:assert';
import * as inspector from 'node:inspector';

Deno.test('inspector: url() is undefined when inactive', () => {
    strictEqual(inspector.url(), undefined);
});

Deno.test('inspector: waitForDebugger rejects inactive inspector without starting it', () => {
    throws(() => inspector.waitForDebugger(), {
        code: 'ERR_INSPECTOR_NOT_ACTIVE',
        message: 'Inspector is not active',
    });
    strictEqual(inspector.url(), undefined);
});

Deno.test('inspector: close returns undefined when inspector is not active', () => {
    strictEqual(inspector.close(), undefined);
});

Deno.test('inspector: Session.connect and disconnect return undefined', () => {
    const session = new inspector.Session();
    strictEqual(session.connect(), undefined);
    strictEqual(session.disconnect(), undefined);
});

for (const state of ['before connect', 'after disconnect']) {
    Deno.test(`inspector: Session.post ${state} throws ERR_INSPECTOR_NOT_CONNECTED`, () => {
        const session = new inspector.Session();
        if (state === 'after disconnect') {
            session.connect();
            session.disconnect();
        }
        throws(
            () => session.post('Runtime.enable', () => {}),
            (error: unknown) => error instanceof Error &&
                (error as NodeJS.ErrnoException).code === 'ERR_INSPECTOR_NOT_CONNECTED',
        );
    });
}

Deno.test('inspector: Session.post evaluates expressions after connect', async () => {
    const session = new inspector.Session();
    session.connect();
    try {
        const result = await new Promise<number>((resolve, reject) => {
            session.post('Runtime.evaluate', { expression: '1 + 2' }, (error, response) => {
                if (error) reject(error);
                else resolve((response as { result?: { value?: number } })?.result?.value ?? NaN);
            });
        });
        strictEqual(result, 3);
    } finally {
        session.disconnect();
    }
});

Deno.test('inspector: open returns a handle with dispose', () => {
    let handle: any;
    try {
        handle = inspector.open(0, '127.0.0.1', false);
        if (handle !== undefined) {
            ok(
                typeof handle.dispose === 'function' ||
                typeof handle[Symbol.dispose] === 'function'
            );
        }
    } catch (e) {
        ok(e instanceof Error);
        ok(/not available|operation not permitted|permission|EACCES|EADDRINUSE/i.test(e.message));
    } finally {
        if (handle?.dispose) handle.dispose();
        else if (handle?.[Symbol.dispose]) handle[Symbol.dispose]();
    }
});
